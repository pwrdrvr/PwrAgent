import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appStyleRules, parseStyleRules } from "./css-style-rules";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const cssPath = path.resolve(testDir, "../app.css");
const css = readFileSync(cssPath, "utf8");

/**
 * The two platforms that paint their own title strip, escaped for a regex,
 * exactly as `app.css` spells them. One constant so that a rule quietly
 * dropping back to win32-only fails every assertion at once rather than one —
 * which is what these `.thread-view` / masthead rules would otherwise do to
 * Linux, silently, since nothing else in the suite renders on it.
 */
const STRIP_PLATFORMS =
  String.raw`:root:is\(\[data-platform="win32"\], \[data-platform="linux"\]\)`;

function extractRootTokens(source: string): Record<string, string> {
  return extractTokensForSelector(source, ":root");
}

function extractTokensForSelector(
  source: string,
  selector: string,
): Record<string, string> {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rootMatch = source.match(
    new RegExp(`${escapedSelector}\\s*\\{(?<body>[\\s\\S]*?)\\n\\}`),
  );
  if (!rootMatch?.groups?.body) {
    throw new Error(`Expected app.css to define a ${selector} token block`);
  }

  return Object.fromEntries(
    [...rootMatch.groups.body.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map(
      ([, name, value]) => [name, value.trim()]
    )
  );
}

/**
 * Pulls the body out of the FIRST top-level CSS rule whose selector
 * matches exactly.
 *
 * "Top-level" means the rule's selector is anchored at the start of a
 * line — every base rule in `app.css` lives at column 0. Attribute-
 * scoped overrides like `:root[data-density="compact"] .thread-row { … }`
 * still mention the selector text but are NOT preceded by a newline +
 * the bare selector, so they're skipped here. The intent of these tests
 * is to lock the *base* rule shape, not every override.
 *
 * Caveat: if `app.css` ever wraps a selector in a `@media` (or
 * `@supports`) block at the top level, this picks the outermost
 * `{ … \n}` it sees, which may not be the rule the test intended. Scope
 * by the surrounding at-rule boundary if/when that happens.
 */
function extractRuleBody(source: string, selector: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ruleMatch = source.match(
    new RegExp(`(?:^|\\n)${escapedSelector}\\s*\\{(?<body>[\\s\\S]*?)\\n\\}`),
  );
  if (!ruleMatch?.groups?.body) {
    throw new Error(`Expected app.css to define ${selector}`);
  }

  return ruleMatch.groups.body;
}

/**
 * The Settings nav's horizontal inset, read off its `padding` shorthand.
 * Two tests need it — one checks it equals the sidebar's lane inset, the
 * other that `.settings-nav__sections` bleeds and re-insets by exactly it —
 * and a copy of the shorthand regex in each is one edit away from drifting.
 * NaN when the shorthand stops matching, so callers can guard once.
 */
function settingsNavInset(source: string): number {
  return Number(
    extractRuleBody(source, ".settings-nav").match(
      /\n\s*padding:\s*0\s+(\d+)px\s+\d+px;/,
    )?.[1],
  );
}

/** First `z-index` in a rule body, NaN when the rule declares none. */
function readZIndex(rule: string): number {
  return Number(rule.match(/z-index:\s*(\d+);/)?.[1] ?? Number.NaN);
}

interface CssRule {
  selector: string;
  body: string;
  line: number;
}

/**
 * Every innermost `selector { body }` block in a stylesheet, in source
 * order, with the 1-based line its selector starts on. Comments are blanked
 * first, so a brace in prose cannot open a block. An at-rule wrapper such as
 * `@media` contributes its inner rules, not itself. For the whole-file
 * sweeps that hold a token to its role, where `extractRuleBody` (first
 * top-level match) would see one rule of many.
 */
function collectRules(source: string): CssRule[] {
  const text = source.replace(/\/\*[\s\S]*?\*\//g, (comment) =>
    comment.replace(/[^\n]/g, " "),
  );
  const rules: CssRule[] = [];
  const open: Array<{ preludeStart: number; brace: number; line: number; nested: boolean }> = [];
  let preludeStart = 0;
  let preludeLine = 0;
  let line = 1;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\n") {
      line += 1;
    } else if (char === "{") {
      if (open.length > 0) {
        open[open.length - 1].nested = true;
      }
      open.push({ preludeStart, brace: index, line: preludeLine, nested: false });
      preludeStart = index + 1;
      preludeLine = 0;
    } else if (char === "}") {
      const block = open.pop();
      if (block && !block.nested) {
        rules.push({
          selector: text.slice(block.preludeStart, block.brace).trim().replace(/\s+/g, " "),
          body: text.slice(block.brace + 1, index),
          line: block.line,
        });
      }
      preludeStart = index + 1;
      preludeLine = 0;
    } else if (char === ";" && open.length === 0) {
      preludeStart = index + 1;
      preludeLine = 0;
    } else if (preludeLine === 0 && !/\s/.test(char)) {
      preludeLine = line;
    }
  }
  return rules;
}

let appCssRules: CssRule[] | undefined;

/** `collectRules(css)`, walked once: the stylesheet is over 1 MB, and the
 *  sweeps that read it only filter the list. */
function collectAppCssRules(): CssRule[] {
  appCssRules ??= collectRules(css);
  return appCssRules;
}

const APP_CSS_SHEET = "styles/app.css";

/** Every renderer stylesheet, `app.css` and the feature sheets beside their
 *  components, each tagged with its `/`-separated path from the renderer
 *  source root on every platform. `app.css` reuses the copy read above. */
const rendererStylesheets: { sheet: string; source: string }[] = readdirSync(
  path.resolve(testDir, "../.."),
  { recursive: true, withFileTypes: true },
)
  .filter((entry) => entry.isFile() && entry.name.endsWith(".css"))
  .map((entry) => {
    const file = path.join(entry.parentPath, entry.name);
    const sheet = path.relative(path.resolve(testDir, "../.."), file).split(path.sep).join("/");
    return { sheet, source: sheet === APP_CSS_SHEET ? css : readFileSync(file, "utf8") };
  });

/** `collectRules` over every renderer stylesheet, each rule tagged with its sheet. */
function collectRendererCssRules(): (CssRule & { sheet: string })[] {
  return rendererStylesheets.flatMap(({ sheet, source }) =>
    sheet === APP_CSS_SHEET
      ? collectAppCssRules().map((rule) => ({ ...rule, sheet }))
      : collectRules(source).map((rule) => ({ ...rule, sheet })),
  );
}

/**
 * The class names on each selector's subject, the compound after its last
 * combinator, one array per selector in the list. Parenthesized arguments
 * and attribute values are dropped first: a class inside `:not(…)` does not
 * name the element, and a comma or space inside `:is(…)` or `[…="…"]` does
 * not split the selector.
 */
function subjectClasses(selectorList: string): string[][] {
  let flat = selectorList.replace(/\[[^\]]*\]/g, "[]");
  while (/\([^()]*\)/.test(flat)) {
    flat = flat.replace(/\([^()]*\)/g, "");
  }
  return flat.split(",").map((selector) => {
    const subject = selector.trim().split(/\s*[>+~]\s*|\s+/).pop() ?? "";
    return [...subject.matchAll(/\.([\w-]+)/g)].map(([, name]) => name);
  });
}

function expandHex(hex: string): string {
  const normalized = hex.replace("#", "");
  if (normalized.length === 3) {
    return [...normalized].map((char) => `${char}${char}`).join("");
  }
  return normalized;
}

function relativeLuminance(hex: string): number {
  const normalized = expandHex(hex);
  const [red, green, blue] = [0, 2, 4].map((start) => {
    const channel = Number.parseInt(normalized.slice(start, start + 2), 16) / 255;
    return channel <= 0.03928
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });

  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(foreground: string, background: string): number {
  const [lighter, darker] = [
    relativeLuminance(foreground),
    relativeLuminance(background),
  ].sort((left, right) => right - left);

  return (lighter + 0.05) / (darker + 0.05);
}

describe("Tangerine Terminal theme contract", () => {
  const tokens = extractRootTokens(css);
  const lightTokens = extractTokensForSelector(css, ':root[data-theme="light"]');

  it("defines the semantic tokens used by the renderer theme", () => {
    expect(tokens).toMatchObject({
      "accent": "#ff8a1f",
      "accent-border": "color-mix(in srgb, var(--accent) 42%, transparent)",
      "accent-bright": "#ffb35c",
      "accent-soft": "color-mix(in srgb, var(--accent) 12%, transparent)",
      "bg-app": "#000000",
      "bg-input": "#080808",
      "bg-panel": "#0a0a0a",
      "bg-panel-elevated": "#101010",
      "bg-panel-hover": "#14110d",
      "bg-row-active": "#120800",
      "bg-sidebar": "#050505",
      "border-strong": "rgba(247, 243, 235, 0.2)",
      "border-subtle": "rgba(247, 243, 235, 0.1)",
      "danger-soft": "rgba(185, 66, 50, 0.24)",
      "danger-text": "#ffb0a1",
      "focus-ring": "var(--accent)",
      "info-text": "#9fc8ff",
      "success-soft": "rgba(74, 148, 92, 0.18)",
      "success-text": "#9ce5b3",
      "terminal-ansi-black": "#000000",
      "terminal-ansi-blue": "#2472c8",
      "terminal-ansi-bright-black": "#666666",
      "terminal-ansi-bright-blue": "#3b8eea",
      "terminal-ansi-bright-cyan": "#29b8db",
      "terminal-ansi-bright-green": "#23d18b",
      "terminal-ansi-bright-magenta": "#d670d6",
      "terminal-ansi-bright-red": "#f14c4c",
      "terminal-ansi-bright-white": "#e5e5e5",
      "terminal-ansi-bright-yellow": "#f5f543",
      "terminal-ansi-cyan": "#11a8cd",
      "terminal-ansi-green": "#0dbc79",
      "terminal-ansi-magenta": "#bc3fbc",
      "terminal-ansi-red": "#cd3131",
      "terminal-ansi-white": "#e5e5e5",
      "terminal-ansi-yellow": "#e5e510",
      "terminal-bg": "#000000",
      "terminal-cursor": "#ffb35c",
      "terminal-cursor-accent": "#160a00",
      "terminal-fg": "#cccccc",
      "terminal-scrollbar-thumb":
        "color-mix(in srgb, var(--terminal-fg) 34%, transparent)",
      "text-muted": "#8c857a",
      "text-primary": "#f7f3eb",
      "text-secondary": "#b8b0a5",
    });
  });

  it("keeps core text and accent pairings above contrast thresholds", () => {
    const pairs: Array<[string, string, number]> = [
      ["text-primary", "bg-app", 4.5],
      ["text-primary", "bg-panel", 4.5],
      ["text-secondary", "bg-app", 4.5],
      ["text-secondary", "bg-panel-elevated", 4.5],
      ["text-muted", "bg-app", 4.5],
      ["text-muted", "bg-panel-elevated", 4.5],
      ["accent", "bg-app", 4.5],
      ["accent", "bg-panel-elevated", 4.5],
      ["button-text", "accent", 4.5],
      ["terminal-fg", "terminal-bg", 4.5],
    ];

    for (const [foreground, background, threshold] of pairs) {
      expect(
        contrastRatio(tokens[foreground], tokens[background]),
        `${foreground} on ${background}`
      ).toBeGreaterThanOrEqual(threshold);
    }
  });

  it("keeps a visible dashed batch border on the active thread in every theme", () => {
    const rules = collectAppCssRules();
    const active = rules.findIndex((rule) => rule.selector === ".thread-row.is-selected");
    const xray = rules.findIndex((rule) => rule.selector === ".thread-row-shell[data-xray-target] > .thread-row");
    const batch = rules.findIndex((rule) => rule.selector.split(", ").includes(".thread-row.is-batch-selected"));
    // The two selectors have equal specificity on a row with both states.
    expect(active).toBeGreaterThanOrEqual(0);
    expect(batch).toBeGreaterThan(active);
    expect(xray).toBeGreaterThanOrEqual(0);
    expect(batch).toBeGreaterThan(xray);
    expect(rules[batch]!.selector.split(", "))
      .toContain(".thread-row-shell[data-xray-target] > .thread-row.is-batch-selected");
    expect(rules[active]!.body).toContain("box-shadow: inset 2px 0 0 0 var(--accent)");
    expect(rules[batch]!.body).toContain("border-style: dashed");
    const ink = rules[batch]!.body.match(/border-color:\s*var\(--([a-z0-9-]+)\)/)?.[1];
    const fill = rules[active]!.body.match(/background:\s*var\(--([a-z0-9-]+)\)/)?.[1];
    expect(ink).toBeDefined();
    expect(fill).toBeDefined();
    const themes = [":root", ':root[data-theme="light"]', ...rules
      .map((rule) => rule.selector).filter((selector) => /^:root\[data-color-theme="[^"]+"\]$/.test(selector))];
    for (const selector of themes) {
      const theme = { ...tokens, ...extractTokensForSelector(css, selector) };
      expect(contrastRatio(theme[ink!], theme[fill!]), selector).toBeGreaterThanOrEqual(3);
    }
  });

  it("keeps every Token Miser verdict ink readable in both themes", () => {
    // The verdict tokens alias status tokens in `:root`, and the light block
    // overrides only the one whose alias fails there — `--status-warning` is
    // 4.0:1 on a light panel. Resolve each alias through the theme it renders
    // in, the way the cascade does, so a new override (or a changed status
    // token) is measured instead of assumed.
    const resolve = (theme: Record<string, string>, name: string): string => {
      const alias = theme[name]?.match(/^var\(--([a-z0-9-]+)\)$/)?.[1];
      return alias ? resolve(theme, alias) : theme[name];
    };
    const themes = {
      dark: tokens,
      light: { ...tokens, ...lightTokens },
    };
    for (const [themeName, theme] of Object.entries(themes)) {
      for (const ink of [
        "savings-great",
        "savings-good",
        "savings-even",
        "savings-over",
      ]) {
        for (const surface of ["bg-panel", "bg-panel-elevated"]) {
          expect(
            contrastRatio(resolve(theme, ink), resolve(theme, surface)),
            `${themeName}: ${ink} on ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("keeps warning text readable where --status-warning is not", () => {
    // Usage pace warnings are sentences and figures. The dot-and-stroke
    // amber fails AA in the light theme, so text reads its own token.
    const resolve = (theme: Record<string, string>, name: string): string => {
      const alias = theme[name]?.match(/^var\(--([a-z0-9-]+)\)$/)?.[1];
      return alias ? resolve(theme, alias) : theme[name];
    };
    for (const [themeName, theme] of Object.entries({ dark: tokens, light: { ...tokens, ...lightTokens } })) {
      for (const surface of ["bg-app", "bg-panel", "bg-panel-elevated"]) {
        expect(
          contrastRatio(resolve(theme, "status-warning-text"), resolve(theme, surface)),
          `${themeName}: status-warning-text on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(extractRuleBody(css, ".usage-pace.is-short")).toContain("var(--status-warning-text)");
    expect(extractRuleBody(css, ".usage-pace-card__hit-label")).toContain("var(--status-warning-text)");
  });

  it("keeps light terminal ANSI white readable on a light canvas", () => {
    expect(lightTokens).toMatchObject({
      "terminal-bg": "#ffffff",
      "terminal-fg": "#333333",
      "terminal-ansi-white": "#555555",
      "terminal-ansi-bright-white": "#a5a5a5",
    });
    expect(contrastRatio(lightTokens["terminal-fg"], lightTokens["terminal-bg"]))
      .toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(lightTokens["terminal-ansi-white"], lightTokens["terminal-bg"]),
    ).toBeGreaterThanOrEqual(4.5);
  });

  it("leaves finished env-action rows flat so the quiet base stays reachable", () => {
    // Every run carries exactly one of three status modifiers, so while all
    // three painted at-rest chrome the transparent base and its :hover rule
    // could never match — a stack of finished actions still rendered as a
    // stack of cards, which is the complaint the flat base exists to answer.
    // Only a live run and a failure earn chrome without being pointed at.
    const painted = ["running", "failed", "exited"].filter((status) =>
      new RegExp(
        `\\.composer__queued--env-action\\.composer__queued--env-action-${status}\\s*\\{[^}]*(background|border-color)`,
      ).test(css),
    );

    expect(painted).toEqual(["running", "failed"]);
  });

  it("keeps the Directories list-item shim boxless", () => {
    // `.directory-row__threads-slot` exists only to carry `role="listitem"`
    // for the controls and sub-thread list inside `.directory-row__threads`
    // (a `role="list"`, which owns only listitem). `display: contents` is what
    // makes that free: the wrapper generates no box, so each child stays a
    // direct flex item of the list. Swap it for a box and a <button> child
    // re-parents into a block container, where it sizes to fit-content
    // whatever its own `display` is — that alone cuts the full-width divider
    // band down to its label, with nothing red anywhere (the Directories lens
    // has no visual-regression snapshot).
    expect(extractRuleBody(css, ".directory-row__threads-slot")).toMatch(
      /display:\s*contents;/,
    );
  });

  it("keeps compact row actions at the WCAG 2.2 target-size floor", () => {
    // 2.5.8 AA is 24x24. Padding alone left these around 22px.
    expect(extractRuleBody(css, ".live-strip__item-action")).toMatch(
      /min-height:\s*24px;/,
    );

    // The Directories lane's "Unpinned" disclosure is an 11px
    // uppercase label, which left the button 13px tall — under the floor,
    // with 23px of safe clickable space between the rows above and below it.
    // Pinned because the CSS comment says "do not trade this back for
    // density" and a comment is not a gate.
    expect(extractRuleBody(css, ".directory-row__thread-divider")).toMatch(
      /min-height:\s*24px;/,
    );

    // The rail's paging control ("Load more threads") is a pill in the PR
    // chip family: shrink-wrapped, 24px, on a themed panel with the strong
    // border. It has been both extremes. A transparent, borderless 12px
    // label passed contrast and the 24px floor, and operators still could
    // not find it. A row-width 30px button fixed that and became the
    // heaviest box in every sub-thread tray. The fill and the strong border
    // are what make it findable, so they stay pinned; so does the size, so
    // it cannot drift back to a slab. The themed fill also keeps a call site
    // from falling back to Chromium's opaque grey slab, which seven of the
    // twelve did when they rendered a classless <button>.
    const showMore = extractRuleBody(css, ".sidebar-show-more");
    expect(showMore).toMatch(/display:\s*inline-flex;/);
    expect(showMore).toMatch(/min-height:\s*24px;/);
    expect(showMore).toMatch(/border-radius:\s*12px;/);
    expect(showMore).toMatch(/font-size:\s*11px;/);
    expect(showMore).toMatch(/align-self:\s*flex-start;/);
    expect(showMore).not.toMatch(/(^|[^-])width:\s*100%;/);
    expect(showMore).toMatch(/background:\s*var\(--bg-panel-elevated\);/);
    expect(showMore).toMatch(/border:\s*1px solid var\(--border-strong\);/);
    // `:hover` matches a busy control, so the hover rule has to exclude one
    // or a control with a page already in flight lights up on a click that
    // goes nowhere. The exclusion has to name `aria-disabled`: the control
    // stopped taking the native property so a focused one is not blurred out
    // from under a keyboard operator, and `:not(:disabled)` matches every
    // busy control there is now.
    expect(css).toContain(
      '.sidebar-show-more:hover:not([aria-disabled="true"])',
    );
    expect(
      extractRuleBody(css, '.sidebar-show-more[aria-disabled="true"]'),
    ).toMatch(/color:\s*var\(--text-muted\);/);

    // Same floor for the thread-row hover cluster: the transcript-gaps
    // pass first shrank these to 22px for visual weight and the review
    // raised them back — 24px is as small as these standalone targets
    // may go. The shared rule carries the height for pin + kebab; the
    // add-reaction chip matches via its cluster override.
    expect(
      extractRuleBody(css, ".thread-row__pin-button,\n.thread-row__overflow-button"),
    ).toMatch(/height:\s*24px;/);
    expect(
      extractRuleBody(css, ".thread-row__actions .thread-row__chip--add-reaction"),
    ).toMatch(/height:\s*24px;/);

    // The title-line unpin control is a real 24x24 target too (axe's
    // target-size rule gives no inline exception to flex-item buttons);
    // the actions' negative block margin collapses the layout footprint
    // back to the title's line, so the card's height doesn't move.
    expect(extractRuleBody(css, ".thread-row__pin")).toMatch(
      /width:\s*24px;[\s\S]*height:\s*24px;/,
    );

    // The pin must not move when the row is hovered: a pin that slid left
    // as the pointer arrived turned clicks on the title into unpins. It
    // holds still because nothing right of it changes width — the
    // timestamp and the kebab share one lane, floored at the kebab's
    // width so the lane is as wide at rest as on hover. Pin the floor to
    // the kebab's own width so resizing one without the other fails here
    // instead of sliding the pin again.
    const kebabWidth = css.match(
      /(?:^|\n)\.thread-row__overflow-button \{[^}]*width:\s*(\d+)px;/,
    )?.[1];
    expect(kebabWidth).toBe("26");
    expect(extractRuleBody(css, ".thread-row__time-lane")).toMatch(
      new RegExp(`min-width:\\s*${kebabWidth}px;`),
    );
    expect(
      extractRuleBody(
        css,
        ".thread-row__time-lane > .thread-row__time,\n.thread-row__time-lane > .thread-row__overflow-button",
      ),
    ).toMatch(/grid-area:\s*1 \/ 1;/);
    // At rest the hover controls must have zero area, not merely zero
    // opacity: axe's target-size rule measures invisible controls, and a
    // border left on a zero-width chip is a 2px target.
    expect(extractRuleBody(css, ".thread-row__pin-button")).toMatch(
      /width:\s*0;[\s\S]*border-width:\s*0;/,
    );
    expect(
      extractRuleBody(css, ".thread-row__actions .thread-row__chip.thread-row__chip--add-reaction"),
    ).toMatch(/border-width:\s*0;/);
    // The hover controls grow from zero width; caught mid-growth they are
    // under 24px. Reduced motion (which the a11y gate emulates) must drop
    // the size transition so they open at full size.
    const reducedMotionGrowth = css.match(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.thread-row__actions \.thread-row__chip--add-reaction,\s*\.thread-row__pin-button \{([^}]*)\}/,
    )?.[1];
    expect(reducedMotionGrowth).toBeDefined();
    expect(reducedMotionGrowth).toMatch(/transition-property:/);
    expect(reducedMotionGrowth).not.toMatch(/width|margin/);
    // The 24px controls give their overhang back at every title notch, so
    // revealing them never changes the card's height.
    expect(extractRuleBody(css, ".thread-row__actions")).toMatch(
      /margin-block:\s*calc\(\(var\(--sidebar-title-size\) \* 1\.25 \+ 2px - 24px\) \/ 2\);/,
    );

    // And the open-thread overlay keeps the explicit floor the old
    // in-flow button carried: at the XS title notch a chipless card
    // computes to 23.75px, so covering the card alone is not enough.
    expect(extractRuleBody(css, ".thread-row__open")).toMatch(
      /min-height:\s*24px;/,
    );

    // The directory summary button is a 2.5.8 target too. The third
    // density pass took its block padding to 2px (content ~20px), so
    // this min-height is the ONLY thing holding the button — and the
    // selected-directory highlight box that shares its chrome — at the
    // floor. Padding is free to move; this is not.
    expect(extractRuleBody(css, ".directory-row__summary")).toMatch(
      /min-height:\s*24px;/,
    );
  });

  it("keeps a busy Star Map action quiet without disabling it", () => {
    // These controls advertise a load in flight with `aria-disabled` rather
    // than the native property, because disabling a FOCUSED control blurs it
    // and drops a keyboard operator off a map of hundreds of cards. Pinned
    // here because the CSS half has no other guard: the renderer tests assert
    // DOM attributes, so deleting these rules leaves a busy button wearing
    // the full accent hover with every test still green.
    expect(css).toContain(
      '.star-map-instance__action:hover:not([aria-disabled="true"])',
    );
    expect(
      extractRuleBody(css, '.star-map-instance__action[aria-disabled="true"]'),
    ).toMatch(/color:\s*var\(--text-muted\);/);
    // The exclusion above is what withdraws the hover, so the quiet rule
    // never restates the base rule's resting values. A restatement is how
    // the two drift when one of them is retuned.
    expect(css).not.toContain(
      '.star-map-instance__action[aria-disabled="true"]:hover',
    );
    // A revert to the native property would take the control out of the tab
    // order again, and the styling would follow it here first.
    expect(css).not.toContain(".star-map-instance__action:disabled");
  });

  it("keeps every border chevron on one size", () => {
    // The band above the composer stacks two disclosure rows whose chevrons
    // sit directly above one another. `.composer__queued-env-action-chevron`
    // was 10px while everything else was 8px, and the mismatch was invisible
    // until the sub-agents strip put the two side by side.
    //
    // `.directory-row__chevron` is deliberately excluded: it lives in the
    // sidebar at a different type scale, not in this band.
    const chevrons = [
      ".live-work-rail__chevron",
      ".live-strip__chevron",
      ".transcript-activity__chevron",
      ".transcript-work-phase-group__chevron",
      ".composer__queued-env-action-chevron",
    ];

    const sizes = chevrons.map((selector) => {
      const body = extractRuleBody(css, selector);
      return {
        selector,
        width: body.match(/\bwidth:\s*([^;]+);/)?.[1]?.trim(),
        height: body.match(/\bheight:\s*([^;]+);/)?.[1]?.trim(),
      };
    });

    for (const size of sizes) {
      expect(size, `${size.selector} geometry`).toMatchObject({
        width: "8px",
        height: "8px",
      });
    }
  });

  it("keeps the band above the composer on one uppercase-label idiom", () => {
    // `.composer__queued-label` shipped without the 0.04em tracking its two
    // neighbours use, so the same 11px/700 caps label rendered two ways
    // depending on which row drew it.
    for (const selector of [
      ".live-work-rail__title",
      ".live-strip__label",
      ".composer__queued-label",
    ]) {
      const body = extractRuleBody(css, selector);
      expect(body, `${selector} label idiom`).toMatch(/font-size:\s*11px;/);
      expect(body, `${selector} label idiom`).toMatch(/font-weight:\s*700;/);
      expect(body, `${selector} label idiom`).toMatch(
        /letter-spacing:\s*0\.04em;/,
      );
      expect(body, `${selector} label idiom`).toMatch(
        /text-transform:\s*uppercase;/,
      );
    }
  });

  it("starts the Pinned group's sticky header where it sticks", () => {
    // A sticky header stops at its scroller's content edge. Any top pad on
    // the lane or the group leaves a strip above the stuck header where
    // scrolled rows show through, and the header jumps on the first scroll.
    expect(extractRuleBody(css, ".sidebar-list--pinned-group")).toMatch(/\bpadding-top:\s*0;/);
    expect(extractRuleBody(css, ".pinned-group")).toMatch(/\bpadding:\s*0 0 4px;/);
    expect(extractRuleBody(css, ".directory-row__header")).toMatch(/\btop:\s*0;/);
  });

  it("sticks the Unpinned divider under its project header", () => {
    // With a long project open, the disclosure that closes it scrolled away
    // with the first rows and was lost among 150 others. It sticks at the
    // header's measured height, opaque and as wide as the header so rows
    // never show beside it, and under the header so it slides beneath it
    // when its list scrolls out.
    const directory = extractRuleBody(css, ".directory-row");
    const divider = extractRuleBody(css, ".directory-row__thread-divider");
    // The divider and the dock both read the project's inset before the
    // header's first measurement replaces this default.
    expect(directory).toMatch(/--directory-row-header-height:\s*24px;/);
    expect(divider).toContain("position: sticky;");
    expect(divider).toMatch(/\btop:\s*var\(--directory-row-header-height\);/);
    expect(divider).toContain("background: var(--bg-sidebar);");
    expect(divider).toMatch(/\bmargin-inline:\s*-8px;/);
    expect(extractRuleBody(css, ".directory-row__threads")).toMatch(/\bpadding-left:\s*8px;/);
    const zIndex = (rule: string): number =>
      Number(/\bz-index:\s*(\d+);/.exec(extractRuleBody(css, rule))?.[1]);
    expect(zIndex(".directory-row__thread-divider")).toBeLessThan(zIndex(".directory-row__header"));
    expect(zIndex(".directory-row__thread-divider")).toBeGreaterThan(zIndex(".thread-row__subthread-toggle"));
    // A target row partly under the stuck divider or the header keeps its
    // insertion line and nest ring there: the bands paint over them.
    for (const indicator of [
      ".thread-row-shell.is-drop-target-before::before,\n.thread-row-shell.is-drop-target-after::after",
      ".thread-row-shell.is-drop-target-inside::after",
    ]) {
      expect(zIndex(indicator)).toBeLessThan(zIndex(".directory-row__thread-divider"));
    }
  });

  it("sticks the Unpinned divider to the lane's bottom edge while the pins run past", () => {
    // In a project with 100+ pins the Unpinned section, open or closed,
    // was hundreds of rows down. The divider also sticks to the bottom.
    // A sticky box stops short of the scroller's end pad, which left a
    // strip of pins showing under the rail, so the inset cancels the pad
    // the lane itself declares.
    const list = extractRuleBody(css, ".directory-list");
    const divider = extractRuleBody(css, ".directory-row__thread-divider");
    expect(list).toMatch(/--directory-list-end-pad:\s*16px;/);
    expect(list).toMatch(/\bpadding-bottom:\s*var\(--directory-list-end-pad\);/);
    // The selected thread's bottom dock lifts it by its reserve; at rest the
    // lift is 0 and the inset cancels the pad.
    expect(divider).toMatch(
      /\bbottom:\s*calc\(var\(--selected-thread-dock-lift, 0px\) - var\(--directory-list-end-pad, 0px\)\);/,
    );
    // Keyboard focus scrolled to the bottom edge must clear the stuck
    // divider: a headless Tab walk through 60 pins left 4 focused rows
    // partly behind it without this. The selected thread's bottom dock adds
    // its lift: the dividers rise by it and the card fills the strip below.
    const dividerHeight = Number(/\bmin-height:\s*(\d+)px;/.exec(divider)?.[1]);
    expect(list).toMatch(new RegExp(
      `\\bscroll-padding-bottom:\\s*calc\\(${dividerHeight}px \\+ var\\(--selected-thread-dock-lift, 0px\\)\\);`,
    ));
  });

  it("keys every sibling combinator to a class, id, or attribute", () => {
    // Chromium indexes `+` and `~` rules by the left compound's class, id,
    // or attribute. A left side with none (`* + *`, `li + li`,
    // `strong + span`) goes into one universal set, which Chromium applies
    // to every insertion anywhere in the app: each sibling after the new
    // node is restyled, with its matching descendants. A thread inserted at
    // the top of a 425-row Unpinned list restyled 8,648 elements this way
    // (2,648 at 125 rows), and as many again on removal; with every such
    // rule rewritten it restyles 26 at any size. `:where(:not(:first-child))`
    // keeps a rule's specificity and needs no sibling combinator. A
    // subsequent-sibling rule onto `*` costs the same for the rows after
    // its left element, so none is allowed either.
    // Splits at `split` characters outside parentheses, attribute brackets,
    // and quotes, so `:is(a, b)`, `[aria-label~="x"]`, and `[title="a + b"]`
    // stay whole.
    const splitTopLevel = (text: string, split: (char: string) => boolean): string[] => {
      const parts: string[] = [];
      let depth = 0;
      let quote: string | undefined;
      let current = "";
      for (const char of text) {
        if (quote) {
          if (char === quote) quote = undefined;
        } else if (char === "\"" || char === "'") quote = char;
        else if (char === "(" || char === "[") depth += 1;
        else if (char === ")" || char === "]") depth -= 1;
        else if (depth === 0 && split(char)) {
          if (current.trim()) parts.push(current.trim());
          if (!/[\s,]/.test(char)) parts.push(char);
          current = "";
          continue;
        }
        current += char;
      }
      if (current.trim()) parts.push(current.trim());
      return parts;
    };
    // A compound's own keys, outside any functional pseudo-class argument.
    const isKeyed = (compound: string): boolean =>
      /[.#[]/.test(compound.replace(/:[\w-]+\((?:[^()]|\([^()]*\))*\)/g, "").replace(/::?[\w-]+/g, ""));
    // Every stylesheet the renderer ships of its own: app.css and the math
    // styles loaded with KaTeX.
    const mathCss = readFileSync(path.resolve(testDir, "../markdown-math.css"), "utf8");
    const offenders = [...appStyleRules, ...parseStyleRules(mathCss)]
      .flatMap((rule) => splitTopLevel(rule.selectors.join(", "), (char) => char === ","))
      .filter((selector) => {
        // Combinators at the top level only: `:has(+ x)` and `:is(a + b)` are not split.
        const tokens = splitTopLevel(selector, (char) => char === "+" || char === "~" || char === ">" || /\s/.test(char));
        return tokens.some((token, index) => (token === "+" || token === "~")
          && (!isKeyed(tokens[index - 1] ?? "") || (token === "~" && tokens[index + 1] === "*")));
      });
    // The tokenizer still finds an unkeyed pair through attribute values and nesting.
    expect(["li + li", "[title=\"a + b\"] li + li", "a[aria-label~=\"x\"] ~ *", ".x + *"].map((selector) =>
      splitTopLevel(selector, (char) => char === "+" || char === "~" || char === ">" || /\s/.test(char))))
      .toEqual([["li", "+", "li"], ["[title=\"a + b\"]", "li", "+", "li"], ["a[aria-label~=\"x\"]", "~", "*"], [".x", "+", "*"]]);
    expect(offenders).toEqual([]);
  });

  it("stacks Unpinned flush on Settled at the lane's bottom edge", () => {
    // Oracle: both bands stuck to the bottom form one opaque run from the
    // lane's edge up. A stuck box keeps none of its flow margin, so an
    // Unpinned inset that also counted Settled's margin-top opened a 4px
    // strip between the bands where pinned rows showed through. A headless
    // Chromium sweep of the real sidebar found it at every scroll position
    // that sticks both, and found focus scrolling a row behind the pair.
    // The selected thread's bottom dock lifts every bottom-stuck band by its
    // reserve (58px is the default card plus plate). The stack must stay
    // flush, ending that far above the edge, with the dock or without it.
    const divider = extractRuleBody(css, ".directory-row__thread-divider");
    const height = Number(/\bmin-height:\s*(\d+)px;/.exec(divider)?.[1]);
    for (const lift of [0, 58]) {
      const vars: Record<string, number> = {
        "--directory-list-end-pad": Number(/--directory-list-end-pad:\s*(\d+)px;/
          .exec(extractRuleBody(css, ".directory-list"))?.[1]),
        "--directory-thread-divider-margin": Number(/--directory-thread-divider-margin:\s*(\d+)px;/.exec(css)?.[1]),
        "--selected-thread-dock-lift": lift,
      };
      // Resolves `calc()` over px literals and the custom properties above.
      const px = (value: string): number => {
        const expression = value
          .replace(/var\((--[\w-]+)(?:,\s*[^)]*)?\)/g, (_, name: string) => {
            expect(vars[name], name).toEqual(expect.any(Number));
            return String(vars[name]);
          })
          .replace(/calc\(/g, "(")
          .replace(/px/g, "");
        expect(expression).toMatch(/^[\d\s+\-*/().]+$/);
        return Number(new Function(`return (${expression});`)());
      };
      const insetOf = (selector: string) => px(/(?<!-)bottom:\s*([^;]+);/.exec(extractRuleBody(css, selector))![1]!);
      // A bottom-stuck box ends `end pad + inset` above the lane's visible edge.
      const settledBottom = vars["--directory-list-end-pad"]! + insetOf(".directory-row__thread-divider");
      const unpinnedBottom = vars["--directory-list-end-pad"]!
        + insetOf('.directory-row__threads--settled .directory-row__thread-divider[data-section="unpinned"]');
      expect({ settledBottom, unpinnedBottom }, `lift ${lift}`)
        .toEqual({ settledBottom: lift, unpinnedBottom: settledBottom + height });
    }
    // Focus scrolling clears the pair, not one band, and the dock's lift.
    expect(extractRuleBody(css, ".directory-list:has(.directory-row__threads--settled)"))
      .toMatch(new RegExp(
        `\\bscroll-padding-bottom:\\s*calc\\(${height * 2}px \\+ var\\(--selected-thread-dock-lift, 0px\\)\\);`,
      ));
  });

  it("does not leave unresolved theme token references in app.css", () => {
    const localTokens = new Set([
      "thinking-scanner-beam-width",
      "thinking-scanner-travel",
      // Scanner tint indirection — defined on `.thinking-scanner`, not
      // `:root`. Every value they resolve to IS a theme token; the locals
      // exist so a variant (the Attention tab's remote-turn readout) can
      // retarget the colour without restating the beam gradient.
      "thinking-scanner-tint",
      "thinking-scanner-tint-bright",
      "thinking-scanner-track",
      // Sidebar rail/lane inset system — defined on `.sidebar`, not `:root`.
      "sidebar-rail-inset",
      "sidebar-lane-inset",
      "sidebar-masthead-pull",
      // Directory divider geometry. Its sticky inset comes from the project
      // row. The thread list shares its gap and margins with the flow marker.
      "directory-row-header-height",
      "directory-thread-row-gap",
      "directory-thread-divider-margin",
      "directory-thread-divider-margin-bottom",
      // The Directories lane's end pad — defined on `.directory-list`.
      "directory-list-end-pad",
      // Pane resize seams — defined on the two resize handles, not `:root`.
      // How far the 11px hit band reaches over the scrolling neighbour's
      // edge; both seams read it so their geometry cannot drift apart.
      "pane-seam-scroll-side",
      // Dialog backdrop inset — defined on `.rename-thread-backdrop`, not
      // `:root`. The archive dialog's height cap subtracts it twice, so the
      // cap and the backdrop's padding cannot drift. Layout, not theme.
      "dialog-backdrop-inset",
      // Sidebar width under the 1100px cap — defined on `.app-shell` inside
      // that media query, not `:root`. The painted grid track and
      // `--sidebar-reserve` both derive from it so the resize grip cannot
      // detach from the wall it straddles. Layout, not theme.
      "sidebar-capped-width",
      // Live run strip row height — defined on `.live-strip`, not `:root`.
      // The four-row scroll cap is derived from it, so the two cannot drift.
      "live-strip-row-h",
      // Thought panel line height — defined on the reasoning live box and
      // body, not `:root`. The live box's four-line cap is derived from it,
      // so the two cannot drift. Layout, not theme.
      "transcript-reasoning-line-height",
      // Transcript pinned headers and fitted command panes — defined on
      // `.transcript-list__items` and the command card's panes, not `:root`.
      // The step each open disclosure level adds to the pinned stack, and
      // the surface a pane's overflow fades paint. Layout, not theme.
      "transcript-pin-step",
      "transcript-pane-surface",
      // Toast stack inset — defined on `.app-toast-stack`, not `:root`. Both
      // of its edges and `useToastStackPlacement` read it. Layout, not theme.
      "app-toast-stack-edge",
      // A fixed-shape notice's fact row count — set inline on its facts list
      // from `fixedShape.factRows`, so the card keeps room for every row its
      // kind can show. Layout, not theme.
      "app-notice-fact-rows",
      // Automations table sticky stack — defined on `.automations-table`, not
      // `:root`. Column-header height, and the measured row height its run
      // lines offset themselves by; both are layout, not theme.
      "automations-header-h",
      "automation-row-h",
      // Star Map sky parallax offset — registered with `@property` as a
      // non-inherited length and written per gesture frame by the screen.
      // Geometry, not theme.
      "star-map-sky-x",
      "star-map-sky-y",
      // Star Map edge arrows — the ray's bearing and the pill's slide along
      // its edge, registered with `@property` and written inline per arrow
      // by the overlay on every painted frame. Geometry, not theme.
      "star-map-edge-angle",
      "star-map-edge-shift",
      // Image lightbox chrome bands — defined on `.image-lightbox`, not
      // `:root`, and widened by the gallery variant and the narrow
      // breakpoint. They set the viewport's insets, so the fit box is the
      // window minus whatever the chrome occupies. Geometry, not theme.
      "lightbox-band-top",
      "lightbox-band-bottom",
      "lightbox-band-side",
      // How much of the top edge the OS is drawing its own window controls
      // over. `0px` on macOS, where `hiddenInset` floats the stoplights inside
      // the renderer's own top-left; the `titleBarOverlay` strip's height on
      // win32 and linux, whose caption buttons the close control has to clear.
      // Platform geometry, not theme.
      "lightbox-os-chrome-h",
      // Token Miser verdict — defined on whatever carries
      // `data-savings-tier`, not `:root`, and set only to one of the
      // `--savings-*` theme tokens. Every surface reads its verdict color
      // through it, so the tier → color map exists once.
      "savings-verdict",
      // Capped composer bands — defined on `.composer__band` and
      // `.star-map-chat-card__band`, not `:root`. The gap is read back by the
      // edge fades' negative margins; the fade color is set only to the
      // band's own surface token.
      "rail-band-gap",
      "rail-band-fade-color",
      // A queued message row's surface, defined on `.composer__queued--message`
      // so the hover actions' fade matches each row tone. Every value it
      // resolves to is a theme token.
      "queued-row-bg",
      // A failed env action row's tint, defined on the failed row so its
      // pinned header can lay the same tint over the band's surface. It
      // mixes two theme tokens.
      "env-action-failed-bg",
      // The pinned header's surface and stuck rule, defined per row state on
      // band rows. Every value they resolve to is a theme token.
      "env-action-header-surface",
      "env-action-header-rule",
      // A slash command's remaining parameters, set inline on
      // `.composer-tiptap-input` as a CSS string and drawn by the last
      // paragraph's ::after. Content, not theme.
      "composer-inline-hint",
      // The operator's installed fonts (Settings → General → Appearance), set
      // inline on <html> as quoted CSS strings by the pre-paint bootstrap
      // and `applyFontAttributes`, and read only under the
      // `data-interface-font` / `data-editor-font` markers. Content, not
      // theme.
      "interface-font-family",
      "editor-font-family",
      // The file preview's horizontal inset, defined on `.file-preview` and
      // set per surface (the dialog and the Files window pad differently).
      // The notice, the line gutter and the table all read it. Geometry, not
      // theme.
      "file-preview-inset",
      // The gap between usage chart bars, defined on `.usage-timeline__plot`.
      // The bars and the slice card's inline position both read it, so the
      // card cannot drift off its bar. Geometry, not theme.
      "usage-bar-gap",
      // The Logs window's line-number gutter, defined on `.log-window__lines`
      // from the digit count of the newest sequence. The rows, the gap rows
      // and the mark row all indent by it. Geometry, not theme.
      "log-gutter-width",
      // A nested tray row's left inset, defined on `.thread-row-shell--nested`
      // from its depth. Every density's row padding, the X-ray card and the
      // nested chevron read it, so the indent and the chevron cannot drift
      // apart. Geometry, not theme.
      "thread-row-inline-start",
      // Ordered-list marker gutter, set on `ol.transcript-message__list` from
      // the list's start and item count so 2- and 3-digit markers do not clip.
      // Geometry, not theme.
      "list-gutter",
      // The PDF viewer's page and text-run geometry. pdf.js sets these inline
      // on the viewer, each page, and each text run as it lays them out, and
      // `.pdf-preview` gives each its pdf.js default. Geometry, not theme.
      "scale-factor",
      "user-unit",
      "total-scale-factor",
      "viewer-container-height",
      "min-font-size",
      "min-font-size-inv",
      "text-scale-factor",
      "font-height",
      "rotate",
      "scale-x",
    ]);
    const tokenReferences = [...css.matchAll(/var\(--([a-z0-9-]+)\)/g)].map(
      ([, token]) => token
    );
    const missingTokens = tokenReferences.filter(
      (token) => !tokens[token] && !localTokens.has(token)
    );

    expect([...new Set(missingTokens)]).toEqual([]);
  });

  it("removes the previous chartreuse accent literals from app.css", () => {
    expect(css).not.toContain("#b8ff4d");
    expect(css).not.toContain("184, 255, 77");
    expect(css).not.toContain("168, 255, 63");
  });

  it("keeps transcript bottom reserve close to the thinking indicator height", () => {
    // The items rule may declare bottom padding either explicitly
    // (`padding-bottom: 10px`) or via the `padding` shorthand
    // (`padding: T R 10px L`). Both are equivalent; the lock here is
    // that the bottom value stays at 10 (transcript-gaps pass: the old
    // 24 stacked with the composer's border-top + 12px pad into a
    // ~37px blank band under the last entry) and that the pending
    // override still drops to 4px while the thinking line is last.
    //
    // The override keys off `.transcript-list__pending-item`, the
    // role="listitem" wrapper the thinking line now renders inside (a
    // bare role="status" child of the role="list" scroller trips
    // aria-required-children). The pending element is always the last
    // child of that wrapper, so the pre-wrapper
    // `.transcript-list__pending:last-child` form would fire even when a
    // questionnaire / approval card follows it.
    const itemsRule = css.match(/\.transcript-list__items\s*\{[\s\S]*?\}/)?.[0];
    expect(itemsRule).toBeDefined();
    expect(itemsRule).toMatch(
      /padding-bottom:\s*10px;|padding:\s*\S+\s+\S+\s+10px(?:\s+\S+)?;/,
    );
    expect(css).toMatch(
      /\.transcript-list__items:has\(\.transcript-list__pending-item:last-child\)\s*\{[\s\S]*?padding-bottom:\s*4px;[\s\S]*?\}/
    );
    // Negative regex stays — guard against accidental large bottom
    // values (>= 40px) regardless of which form is used.
    expect(itemsRule).not.toMatch(
      /padding-bottom:\s*(?:[4-9]\d|\d{3,})px;|padding:\s*\S+\s+\S+\s+(?:[4-9]\d|\d{3,})px(?:\s+\S+)?;/,
    );
  });

  it("keeps messaging origin actors visible when breadcrumbs are truncated", () => {
    const actorRules = [
      ...css.matchAll(
        /(?:^|\n)\.transcript-message__messaging-actor\s*\{(?<body>[\s\S]*?)\n\}/g,
      ),
    ];

    expect(actorRules).toHaveLength(1);
    expect(actorRules[0]?.groups?.body).toContain("flex: 0 0 auto;");
  });

  it("keeps loading draggable without masking clicks behind the empty state", () => {
    const emptyStateRule = extractRuleBody(css, ".thread-empty-state");
    const pendingMainRule = extractRuleBody(css, ".app-main--thread-detail-pending");

    expect(emptyStateRule).toContain("padding: 0 16px;");
    expect(emptyStateRule).toContain("flex: 1;");
    expect(emptyStateRule).toContain("min-height: 0;");
    expect(emptyStateRule).not.toContain("-webkit-app-region: drag;");
    expect(pendingMainRule).toContain("-webkit-app-region: drag;");
    expect(css).not.toMatch(
      /\.thread-empty-state \*\s*\{[\s\S]*?-webkit-app-region:\s*drag;[\s\S]*?\}/
    );
  });

  it("keeps thread migration project headers sticky inside the project list", () => {
    const projectHeaderRule = extractRuleBody(
      css,
      ".settings-thread-management__project-head",
    );

    expect(projectHeaderRule).toContain("position: sticky;");
    expect(projectHeaderRule).toContain("top: 0;");
    expect(projectHeaderRule).toContain("z-index: 3;");
    expect(projectHeaderRule).toContain("background: var(--bg-panel-elevated);");
  });

  it("keeps first-run and warning overlays clickable without losing window drag affordances", () => {
    const overlayRule = extractRuleBody(css, ".get-started-overlay");
    const titlebarRule = extractRuleBody(css, ".get-started__titlebar");
    const warningBannerRule = extractRuleBody(css, ".codex-config-warning-banner");

    expect(overlayRule).toContain("-webkit-app-region: no-drag;");
    expect(css).toMatch(
      /\.get-started-overlay__scrim\s*\{[\s\S]*?pointer-events:\s*none;[\s\S]*?\}/
    );
    expect(titlebarRule).toContain("-webkit-app-region: drag;");
    expect(css).toMatch(
      /\.get-started__titlebar button\s*\{[\s\S]*?-webkit-app-region:\s*no-drag;[\s\S]*?\}/
    );
    expect(warningBannerRule).toContain("-webkit-app-region: no-drag;");
  });

  it("keeps confirm modal frames neutral and puts danger on the action", () => {
    // The detach-PR dialog once drew its whole frame in --danger-border,
    // which blue-dark's salmon danger base turned into an orange box.
    for (const selector of [".pr-detach-warning-dialog", ".settings-confirm-dialog"]) {
      const frame = extractRuleBody(css, selector);
      expect(frame).toContain("border: 1px solid var(--border-subtle);");
      expect(frame).not.toContain("--danger");
    }

    // Seven dialogs share these action rules. The (0,1,1) tone rule once
    // outranked `.button--danger`, so Detach drew neutral; it may size every
    // button but must exempt the danger action from its tone.
    const actionButton = extractRuleBody(css, ".pr-detach-warning-dialog__actions button");
    expect(actionButton).not.toMatch(/(^|\s)(border|border-color|background|background-color|color)\s*:/);
    expect(
      extractRuleBody(css, ".pr-detach-warning-dialog__actions button:where(:not(.button--danger))"),
    ).toContain("border-color: var(--border-subtle);");
  });

  it("tones every destructive button through one unscoped .button--danger", () => {
    // `.button--danger` was once selected only under the detach-PR dialog, so
    // the Delete profile and Delete key confirms that also carried it drew as
    // plain buttons. Five other classes each restated the tone their own way.
    const rules = rendererStylesheets.flatMap(({ sheet, source }) =>
      parseStyleRules(source).map((rule) => ({ ...rule, sheet })),
    );

    const base = rules.filter((rule) => rule.selectors.includes(".button--danger"));
    expect(base.map((rule) => [rule.sheet, rule.atRules])).toEqual([[APP_CSS_SHEET, []]]);
    expect(base[0]?.body).toContain("border-color: var(--danger-border);");
    expect(base[0]?.body).toContain("color: var(--danger-text);");

    // Any other rule that selects the modifier may size or place it, never
    // retone it. A `:not(.button--danger)` exemption does not select it.
    const retones = rules
      .filter((rule) => rule.selectors.some((selector) => {
        const selects = selector.replace(/:not\([^)]*\)/g, "");
        return /\.button--danger\b/.test(selects) && !selects.startsWith(".button--danger:");
      }))
      .filter((rule) => !rule.selectors.includes(".button--danger"))
      .filter((rule) => /(^|\s|;)(border|border-color|background|background-color|color)\s*:/.test(rule.body))
      .map((rule) => `${rule.sheet}: ${rule.selectors.join(", ")}`);
    expect(retones).toEqual([]);

    const retired = /\.(settings-danger-button|resources-button--danger|research-button--danger|env-button--danger|composer__action-button--danger)\b/;
    expect(
      rules
        .filter((rule) => rule.selectors.some((selector) => retired.test(selector)))
        .map((rule) => `${rule.sheet}: ${rule.selectors.join(", ")}`),
    ).toEqual([]);
  });

  it("keeps the Codex config warning card neutral with a readable amber eyebrow", () => {
    // The card was tinted 8% amber with an amber border, which read as a
    // beige panel in the blue themes. The eyebrow carries the warning, in
    // the text token, since --status-warning is the dot-and-stroke amber.
    const card = extractRuleBody(css, ".codex-config-warning-banner");
    expect(card).toContain("border: 1px solid var(--border-subtle);");
    expect(card).toContain("background: var(--bg-panel-elevated);");
    expect(card).not.toContain("--status-warning");
    expect(extractRuleBody(css, ".codex-config-warning-banner__eyebrow"))
      .toContain("color: var(--status-warning-text);");
  });

  it("keeps every floating surface frame out of the status tones", () => {
    // State by emphasis and badges, not colored panels (desktop style
    // guide). The status tones are per-theme hues, so a frame drawn in one
    // changes character with the theme: blue-dark's salmon --danger-base
    // turned the detach-PR dialog into an orange box (#2600), and an 8%
    // amber tint turned the Codex config warning into a beige panel in
    // blue-light (#2620). The accent tokens follow each theme's own hue and
    // stay allowed; the update banner frames itself in them on purpose.
    // Feature stylesheets count too: the API key banners tinted their frames
    // in api-keys-settings.css, which an app.css-only sweep never read.
    const rules = collectRendererCssRules();
    const frames: string[][] = [];
    for (const rule of rules) {
      const fixed = /(?:^|[;{\s])position:\s*fixed\b/.test(rule.body);
      for (const classes of subjectClasses(rule.selector)) {
        if (fixed && classes.length > 0) {
          frames.push(classes);
        }
        // A dialog inside a fixed scrim is the frame the eye reads, though
        // only its modal parent is fixed. `__element` parts are its contents.
        for (const name of classes) {
          if (/dialog|modal|banner|toast/.test(name) && !name.includes("__")) {
            frames.push([name]);
          }
        }
      }
    }
    const isFrame = (classes: string[]): boolean =>
      frames.some((frame) => frame.every((name) => classes.includes(name)));
    // A walker that found nothing would pass everything.
    for (const selector of [".pr-detach-warning-dialog", ".codex-config-warning-banner", ".app-notice-toast", ".jump-palette"]) {
      expect(isFrame(subjectClasses(selector)[0]), `${selector} is a floating frame`).toBe(true);
    }

    const statusTone =
      /var\(--(?:status-(?:warning|error|ok)|danger|success|info|warning|savings)(?:-[a-z0-9-]+)?\)/;
    const frameDeclaration =
      /(?:^|[;{\s])((?:border(?:-(?:top|right|bottom|left))?|outline)(?:-color)?|background(?:-color)?)\s*:\s*([^;]+)/g;
    const offenders: string[] = [];
    for (const rule of rules) {
      if (!subjectClasses(rule.selector).some(isFrame)) {
        continue;
      }
      for (const [, property, value] of rule.body.matchAll(frameDeclaration)) {
        if (statusTone.test(value)) {
          offenders.push(`${rule.sheet}:${rule.line} ${rule.selector} { ${property}: ${value.trim()} }`);
        }
      }
    }
    expect(offenders, "floating frames drawn in a status tone").toEqual([]);
  });

  it("colors warning text with --status-warning-text, never the stroke token", () => {
    // --status-warning is for dots, strokes, and meters (UI-THEME.md).
    // Tangerine light gives text its own darker amber, because the stroke
    // amber fails AA as type; every other theme aliases the two.
    const offenders = collectAppCssRules().flatMap((rule) =>
      [...rule.body.matchAll(/(?:^|[;{\s])color\s*:\s*([^;]+)/g)]
        .filter(([, value]) => /var\(--status-warning\)/.test(value))
        .map(([, value]) => `app.css:${rule.line} ${rule.selector} { color: ${value.trim()} }`),
    );
    expect(offenders, "color: reads --status-warning instead of --status-warning-text").toEqual([]);
  });

  it("carries notice tone on the title-row dot, not the card", () => {
    // State by emphasis and badges, not colored panels (desktop style guide):
    // the card is neutral in every tone, and the dot and countdown carry it.
    const noticeRule = extractRuleBody(css, ".app-notice-toast");
    expect(noticeRule).toContain("border: 1px solid var(--border-subtle);");
    expect(noticeRule).toContain("background: var(--bg-panel-elevated);");
    expect(css).not.toMatch(/\.app-notice-toast\[data-tone="[a-z]+"\]\s*\{/);
    expect(css).not.toContain("app-notice-toast__eyebrow");
    expect(
      extractRuleBody(css, ".app-notice-toast__dot.status-dot--neutral"),
    ).toContain("background: var(--text-muted);");
    for (const [tone, token] of [
      ["warning", "--status-warning"],
      ["success", "--status-ok"],
      ["error", "--status-error"],
    ]) {
      expect(
        extractRuleBody(css, `.app-notice-toast[data-tone="${tone}"] .app-notice-toast__timer`),
      ).toContain(`var(${token})`);
    }
  });

  it("carries inline notice tone on the label, not the panel", () => {
    // Every theme's danger and warning hues are warm, so a panel tinted with
    // them read as a salmon or beige box in blue and the other cool themes.
    // Each frame is a neutral card; a dot, title, eyebrow, icon, or the
    // line's own text carries the tone. Text may wear a tone token; the
    // frame's border and fill may not.
    const statusFill = /--(danger|warning|success|info|status)-|--accent-(soft|border)/;
    const frameDeclarations = (rule: string) =>
      rule.match(/^\s*(border|background)[a-z-]*:[^;]*;/gm)?.join("\n") ?? "";
    for (const selector of [
      ".settings-archive-banner",
      ".settings-plugin-notice",
      ".thread-peer-offline-notice",
      ".settings-inline-notice",
      ".rbac-callout",
      ".sidebar-error,\n.transcript-error",
      ".thread-search__error",
      ".settings-list-validation__item",
      ".pr-activity__notice",
    ]) {
      const frame = extractRuleBody(css, selector);
      expect(frame, selector).toContain("border: 1px solid var(--border-subtle);");
      expect(frame, selector).toContain("background: var(--bg-panel-elevated);");
      expect(frameDeclarations(frame), selector).not.toMatch(statusFill);
    }
    const settled = extractRuleBody(
      css,
      ".progress-strip--ok,\n.progress-strip--error,\n.progress-strip--notice",
    );
    expect(settled).toContain("border-color: var(--border-subtle);");
    expect(settled).toContain("background: var(--bg-panel-elevated);");
    // A modifier may recolor the line, never refill the frame.
    for (const selector of [
      ".settings-plugin-notice--success",
      ".settings-plugin-notice--error",
      ".settings-mcp-probe--ok",
      ".settings-mcp-probe--err",
    ]) {
      expect(frameDeclarations(extractRuleBody(css, selector)), selector).toBe("");
    }
    expect(css).not.toMatch(/\n\.settings-panel--error\s*\{/);
    expect(css).not.toMatch(/\n\.rbac-callout\.is-danger\s*\{/);

    expect(extractRuleBody(css, ".settings-archive-banner__text b"))
      .toContain("color: var(--danger-text);");
    expect(extractRuleBody(css, ".settings-panel--error .settings-panel__header .eyebrow"))
      .toContain("color: var(--danger-text);");
    expect(extractRuleBody(css, ".pr-activity__notice-title"))
      .toContain("color: var(--status-warning-text);");
    expect(extractRuleBody(css, ".rbac-callout.is-danger .rbac-callout__icon"))
      .toContain("color: var(--danger-text);");
    expect(extractRuleBody(css, ".thread-peer-offline-notice__dot"))
      .toContain("background: var(--status-warning);");
    expect(extractRuleBody(css, ".composer__queued--unavailable.composer__queued--warning .composer__queued-label"))
      .toContain("color: var(--status-warning-text);");
  });

  it("sizes a notice to its content and scrolls only the text", () => {
    // A paged notice was a fixed 208px, which clipped a long one mid-line
    // and left blank space under a short one.
    const noticeRule = extractRuleBody(css, ".app-notice-toast");
    const contentRule = extractRuleBody(css, ".app-notice-toast__content");
    expect(noticeRule).toContain("width: fit-content;");
    expect(noticeRule).toContain("max-height: min(360px, calc(100vh - 96px));");
    expect(noticeRule).not.toContain("height: min(208px");
    expect(css).not.toContain('.app-notice-toast[data-navigable="true"] {');
    expect(contentRule).toContain("min-height: 0;");
    expect(contentRule).toContain("overflow-y: auto;");
  });

  it("keeps notice controls compact and at the WCAG 2.5.8 target size", () => {
    const iconRule = extractRuleBody(css, ".app-notice-toast__icon-button");
    const buttonRule = extractRuleBody(css, ".app-notice-toast__button");
    const actionsRule = extractRuleBody(css, ".app-notice-toast__custom-actions");
    expect(iconRule).toContain("width: 24px;");
    expect(iconRule).toContain("height: 24px;");
    expect(iconRule).toContain("border: 0;");
    // `.button` sets no font size; without one the label inherits 16px.
    expect(buttonRule).toContain("min-height: 24px;");
    expect(buttonRule).toContain("font-size: 12px;");
    expect(buttonRule).toContain("white-space: nowrap;");
    expect(actionsRule).toContain("flex-wrap: wrap;");
    expect(actionsRule).toContain("margin-left: auto;");
  });

  it("lets transcript scroll restoration own scroll anchoring", () => {
    expect(css).toMatch(
      /\.transcript-list__items\s*\{[\s\S]*?overflow-anchor:\s*none;[\s\S]*?\}/
    );
  });

  it("keeps thread header titles tall enough for descenders", () => {
    const compactTitleRule = extractRuleBody(css, ".thread-header__compact-title");
    const threadRowTitleRule = extractRuleBody(css, ".thread-row__title");

    expect(css).toMatch(
      /\.thread-header__title,\s*\.thread-empty-state h2\s*\{[\s\S]*?line-height:\s*1\.16;[\s\S]*?\}/
    );
    // The header title trims to its cap height (it shares the y=20
    // centreline), so its descender room is symmetric block padding from
    // the grouped crumb rule. A one-sided `padding-bottom` here would win the
    // cascade and lift the capitals off centre again, as its old 2px did.
    expect(compactTitleRule).not.toMatch(/padding(-bottom|-block)?:/);
    expect(css).toMatch(
      /\.thread-header__compact-title,[^{}]*\{\s*padding-block:\s*4px;\s*\}/,
    );
    expect(compactTitleRule).toContain("line-height: 1.25;");
    expect(threadRowTitleRule).toContain("padding-bottom: 2px;");
    expect(threadRowTitleRule).toContain("line-height: 1.25;");
    expect(css).not.toMatch(
      /\.thread-header--launchpad \.thread-header__title\s*\{[\s\S]*?line-height:\s*1\.05;[\s\S]*?\}/
    );
    expect(compactTitleRule).not.toContain("line-height: 1;");
  });

  it("keeps Settings select values tall enough for descenders", () => {
    const settingsSelectRule = extractRuleBody(css, ".settings-select");

    expect(settingsSelectRule).toContain("line-height: 1.2;");
    expect(settingsSelectRule).not.toContain("line-height: 1;");
  });

  it("uses composer-style compact chips for provider defaults", () => {
    const providerSelectRule = extractRuleBody(css, ".settings-select--chip");
    const composerSelectRule = extractRuleBody(css, ".composer-dropdown__button");

    expect(providerSelectRule).toContain("height: 26px;");
    expect(providerSelectRule).toContain("border-radius: 999px;");
    expect(providerSelectRule).toContain("background-color: var(--bg-input);");
    expect(providerSelectRule).toContain("font-size: 13px;");
    expect(providerSelectRule).toContain("font-weight: var(--font-weight-medium);");
    expect(composerSelectRule).toContain("min-height: 26px;");
    expect(composerSelectRule).toContain("border-radius: 999px;");
    expect(composerSelectRule).toContain("background: var(--bg-input);");
    expect(composerSelectRule).toContain("font-size: 13px;");
    expect(composerSelectRule).toContain("font-weight: var(--font-weight-medium);");
  });

  it("keeps messaging indicators ahead of thread header title overflow", () => {
    const headerMainRule = extractRuleBody(css, ".thread-header__main");
    const statusBarRule = extractRuleBody(css, ".messaging-status-bar");
    const eyebrowRowRule = extractRuleBody(css, ".thread-header__eyebrow-row");
    const compactTitleRule = extractRuleBody(css, ".thread-header__compact-title");

    expect(headerMainRule).toContain("flex: 1 1 0;");
    expect(statusBarRule).toContain("flex: 0 0 auto;");
    expect(statusBarRule).toContain("min-width: max-content;");
    expect(eyebrowRowRule).toContain("min-width: 0;");
    expect(compactTitleRule).toContain("flex: 0 1 auto;");
    // `clip`, not `hidden`: `hidden` cut the title button's whole focus ring.
    expect(compactTitleRule).toContain("overflow: clip;");
    expect(compactTitleRule).toContain("overflow-clip-margin: 4px;");
    expect(css).toMatch(
      /\.thread-header__eyebrow-row > \.thread-row__chip\s*\{[\s\S]*?flex:\s*0 0 auto;[\s\S]*?\}/
    );
  });

  it("keeps the entire Messaging control interactive in Settings title bars", () => {
    const titlebarDragRuleIndex = css.indexOf(".settings-titlebar * {");
    const messagingNoDragRuleIndex = css.indexOf(
      ".settings-titlebar .messaging-status-bar,",
    );

    expect(titlebarDragRuleIndex).toBeGreaterThan(-1);
    expect(messagingNoDragRuleIndex).toBeGreaterThan(titlebarDragRuleIndex);
    expect(css).toMatch(
      /\.settings-titlebar \.messaging-status-bar,\s*\.settings-titlebar \.messaging-status-bar \*\s*\{[\s\S]*?-webkit-app-region:\s*no-drag;[\s\S]*?\}/,
    );
  });

  it("keeps everything inside a title-strip control out of the drag region", () => {
    // `.thread-header *` and `.settings-titlebar *` make every descendant a
    // drag region. Opting out only the control left its icon one, so the
    // breadcrumb's project caret took clicks and hover only at its edges.
    expect(css).toMatch(
      /\.thread-header button,\s*\.thread-header button \*,\s*\.thread-header input,\s*\.thread-header a,\s*\.thread-header a \*,\s*\.thread-header select\s*\{\s*-webkit-app-region:\s*no-drag;\s*\}/,
    );
    expect(css).toMatch(
      /\.settings-titlebar button,\s*\.settings-titlebar button \*,[\s\S]*?\.settings-titlebar \[role="button"\] \*\s*\{\s*-webkit-app-region:\s*no-drag;\s*\}/,
    );
  });

  it("keeps the Settings sheet's title bar out of the window drag region", () => {
    // `.settings-titlebar` is window chrome only when Settings fills the
    // window. The sheet draws it mid-window as the dialog's header, where a
    // drag region grabbed the window on a press of the breadcrumb.
    const sheetRule = css.match(
      /\.settings-sheet \.settings-titlebar,\s*\.settings-sheet \.settings-titlebar \*\s*\{([^}]*)\}/,
    );
    expect(sheetRule?.[1]).toContain("-webkit-app-region: no-drag;");
  });

  it("drops the macOS masthead width from the Settings sheet's nav", () => {
    // 216px fits the brand masthead past the stoplights; the sheet has no
    // masthead, so its nav keeps the plain 188px column.
    const sheetColumns = css.match(
      /:root\[data-platform="darwin"\] \.settings-sheet \.settings-screen\s*\{([^}]*)\}/,
    );
    expect(sheetColumns?.[1]).toContain("grid-template-columns: 188px minmax(0, 1fr);");
  });

  it("lets the breadcrumb's project link shrink beside the thread title", () => {
    // `overflow: clip` is not a scroll container, so without an explicit
    // `min-width: 0` the flex item's minimum is the whole unwrapped name, and
    // a narrow header squeezed the thread title to 0px instead.
    const rule = extractRuleBody(css, ".thread-header__eyebrow--link");
    expect(rule).toMatch(/overflow:\s*clip;/);
    expect(rule).toMatch(/min-width:\s*0;/);
  });

  it("keeps the header machine chip and its menu out of the drag region", () => {
    // The menu is a descendant of `.thread-header`, so the header's
    // `.thread-header *` drag rule reaches every box in it.
    expect(css).toMatch(
      /\.thread-header \.thread-header__machine,\s*\.thread-header \.thread-header__machine \*\s*\{[\s\S]*?-webkit-app-region:\s*no-drag;[\s\S]*?\}/,
    );
  });

  it("layers MCP action menus above full-window settings", () => {
    const menuRule = extractRuleBody(css, ".settings-mcp-context-menu");
    const settingsRule = extractRuleBody(css, ".app-shell__settings-layer");
    expect(readZIndex(menuRule)).toBeGreaterThan(readZIndex(settingsRule));
  });

  it("layers Messaging popovers and tooltips above full-window settings", () => {
    const appTitlebarRule = extractRuleBody(css, ".app-titlebar");
    const settingsLayerRule = extractRuleBody(css, ".app-shell__settings-layer");
    const messagingTooltipRule = extractRuleBody(
      css,
      ".messaging-status-tooltip",
    );

    expect(settingsLayerRule).toContain("z-index: 120;");
    expect(appTitlebarRule).toContain("z-index: 130;");
    expect(messagingTooltipRule).toContain("z-index: 140;");
  });

  it("keeps every Windows title-bar control and hover bridge interactive", () => {
    const appTitlebarRuleIndex = css.indexOf(".app-titlebar {");
    const titlebarControlsRuleIndex = css.indexOf(
      ".app-titlebar__left,\n.app-titlebar__left *,",
    );

    expect(appTitlebarRuleIndex).toBeGreaterThan(-1);
    expect(titlebarControlsRuleIndex).toBeGreaterThan(appTitlebarRuleIndex);
    expect(css).toMatch(
      /\.app-titlebar__left,\s*\.app-titlebar__left \*,\s*\.app-titlebar__right,\s*\.app-titlebar__right \*\s*\{[\s\S]*?-webkit-app-region:\s*no-drag;[\s\S]*?\}/,
    );
  });

  it("keeps the thread title reveal hit target to the rendered title text", () => {
    const compactTitleRule = extractRuleBody(css, ".thread-header__compact-title");
    const titleButtonRule = extractRuleBody(css, ".thread-header__title-button");

    expect(compactTitleRule).toContain("width: fit-content;");
    expect(compactTitleRule).toContain("max-width: min(58vw, 520px);");
    expect(titleButtonRule).toContain("display: inline-block;");
    expect(titleButtonRule).toContain("max-width: 100%;");
    expect(titleButtonRule).not.toMatch(/(?:^|\n)\s*width:\s*100%;/);
  });

  it("clips the thread pane without making it a scroll container", () => {
    // `.celestial-watermark` bleeds past the pane's bottom-right corner. Under
    // `overflow: hidden` that bleed was 56px of scroll range with no
    // scrollbar, so a centered `scrollIntoView` slid the transcript, composer,
    // and rail up under the header for good.
    expect(extractRuleBody(css, ".celestial-watermark")).toContain("bottom: -56px;");
    const layoutRule = extractRuleBody(css, ".thread-view__layout");
    expect(layoutRule).toContain("overflow: clip;");
    expect(layoutRule).not.toContain("overflow: hidden;");
  });

  it("scrolls launchpad setup output while preserving the header and composer", () => {
    const setupComposerRule = extractRuleBody(
      css,
      ".thread-view__launchpad-composer.is-materializing"
    );
    const setupTranscriptRule = extractRuleBody(css, ".thread-view__launchpad-transcript");
    const composerRule = extractRuleBody(
      css,
      ".thread-view__launchpad-composer.is-materializing > .composer"
    );

    expect(setupComposerRule).toContain("flex: 1 1 0;");
    expect(setupComposerRule).toContain("min-height: 0;");
    expect(setupTranscriptRule).toContain("flex: 1 1 0;");
    expect(setupTranscriptRule).toContain("min-height: 0;");
    expect(setupTranscriptRule).toContain("overflow-y: auto;");
    expect(composerRule).toContain("flex-shrink: 0;");
  });

  it("keeps environment setup status, copying, and path wrapping on theme tokens", () => {
    const setupRule = extractRuleBody(css, ".launchpad-pending--setup");
    const successRule = extractRuleBody(
      css,
      ".launchpad-pending__status--success"
    );
    const copyButtonRule = extractRuleBody(
      css,
      ".transcript-copy-button.transcript-copy-button--setup"
    );

    expect(setupRule).toContain("container-type: inline-size;");
    expect(successRule).toContain("border-color: var(--success-border);");
    expect(successRule).toContain("background: var(--success-soft);");
    expect(successRule).toContain("color: var(--success-text);");
    expect(copyButtonRule).toContain("opacity: 1;");
    expect(css).toMatch(
      /@container \(max-width: 1000px\)\s*\{[\s\S]*?\.launchpad-pending__meta-path\s*\{[\s\S]*?grid-column:\s*1 \/ -1;/
    );
  });

  it("keeps composer error rows selectable and directly copyable", () => {
    const detailRule = extractRuleBody(css, ".composer__queued-env-action-output");
    const copyButtonRule = extractRuleBody(
      css,
      ".transcript-copy-button--composer-error"
    );

    expect(detailRule).toContain("user-select: text;");
    expect(copyButtonRule).toContain("opacity: 1;");
  });

  it("keeps pricing usage cards selectable and directly copyable", () => {
    const pricingRowRule = extractRuleBody(css, ".pricing-usage-row");
    const pricingRunningTotalRule = extractRuleBody(css, ".pricing-running-total");

    expect(pricingRowRule).toContain("user-select: text;");
    expect(pricingRunningTotalRule).toContain("user-select: text;");
  });

  it("keeps transcript link chips atomic during selection", () => {
    const prChipRule = extractRuleBody(css, ".pr-chip");
    const transcriptPrChipRule = extractRuleBody(css, ".thread-markdown .pr-chip");
    const skillChipRule = extractRuleBody(css, ".skill-chip--transcript");
    const threadChipRule = extractRuleBody(css, ".thread-chip");

    expect(prChipRule).toContain("-webkit-user-select: none;");
    expect(prChipRule).toContain("user-select: none;");
    expect(transcriptPrChipRule).toContain("-webkit-user-select: all;");
    expect(transcriptPrChipRule).toContain("user-select: all;");
    expect(skillChipRule).toContain("-webkit-user-select: none;");
    expect(skillChipRule).toContain("user-select: none;");
    expect(threadChipRule).toContain("-webkit-user-select: none;");
    expect(threadChipRule).toContain("user-select: none;");
  });

  it("anchors the context rail below the header and reserves one shared width for the chat", () => {
    // The rail is anchored to `.thread-view__layout` (absolute), NOT the
    // window, so it starts below the thread header. The header therefore owns
    // its full width — it must NOT carry a rail-width gutter (the old
    // `position: fixed; top: 0` rail overlapped the header and forced the
    // toggles/MSG to squash, then slide under the rail).
    expect(extractRuleBody(css, ".context-rail")).toContain(
      "position: absolute;"
    );
    // A media query must NOT flip the rail back to `position: static` (the
    // old "stack the rail below the chat" narrow-width design) — anchored
    // absolute, an in-flow full-width rail collapses the chat to zero width.
    expect(css).not.toMatch(
      /@media[^{]*\{[\s\S]*?\.context-rail[^{]*\{[^}]*position:\s*static/
    );
    // A rail-width gutter on the header is forbidden everywhere the rail is
    // anchored below the header — which is macOS and Linux. Windows is the one
    // exception, and it is allowed only because it ALSO moves the rail (see
    // the Windows test below): there the rail runs the full column height, so
    // the header has to stop at it. Assert the exception is exactly one rule
    // and that it is platform-scoped, rather than dropping the guard.
    // Anchored at a rule boundary: unanchored, the leading `[^{}]*` retried
    // from every character of the stylesheet and cost about 0.6s. The anchor
    // is a lookbehind so it does not consume the previous rule's `}`, which
    // would hide a matching rule that directly follows another match.
    const headerRailGutters = [
      ...css.matchAll(
        /(?<![^{}])([^{}]*\.thread-header[^{}]*)\{([^}]*padding-right:\s*calc\(var\(--context-rail-effective[^}]*)\}/g,
      ),
    ];
    expect(headerRailGutters).toHaveLength(1);
    expect(headerRailGutters[0][1]).toContain('[data-platform="win32"]');
    // Single source of truth for the chat-side gutter: `--context-rail-effective`
    // is computed once on `.thread-view`, sidebar-aware (not a bare `vw`) so a
    // wide rail can't starve the chat on a narrow window. The panel renders at
    // it and the chat column reserves it (+ the 48px spine) — same value, so
    // the panel can never render wider than its reserved gutter. A right-docked
    // thread terminal caps it further (`--thread-terminal-rail-cap`, written by
    // `useThreadTerminalDock`), so the chat keeps its 400px with both beside it.
    expect(css).toMatch(
      /--context-rail-effective:\s*min\(\s*var\(--context-rail-width, 380px\),\s*max\(240px, calc\(100vw - var\(--sidebar-reserve, 408px\) - 448px\)\),\s*var\(--thread-terminal-rail-cap, 100vw\)\s*\);/
    );
    expect(css).toContain(
      "padding-right: calc(var(--context-rail-effective, 380px) + 48px);"
    );
    expect(css).toContain("width: var(--context-rail-effective, 380px);");
    // The narrow-width media query must NOT zero the rail gutter or drop the
    // header reserve to a fixed 56px anymore.
    expect(css).not.toMatch(
      /@media \(max-width: 1100px\)[\s\S]*?\.thread-header,[\s\S]*?padding-right:\s*56px;/
    );
    expect(css).not.toContain("the header reclaims the space");
    // The sidebar-hidden override must zero the reserve so the rail reclaims
    // the freed space instead of subtracting a sidebar that isn't on screen.
    expect(css).toMatch(
      /\.app-shell\[data-sidebar-hidden="true"\][^{]*\{[^}]*--sidebar-reserve:\s*0px;/
    );
  });

  it("runs the painted-strip rail the full column height and bounds the header with it", () => {
    // Windows and Linux draw their own full-width title strip, and that strip
    // carries the window chrome (panel toggles, Star Map, MSG). What is left in the thread
    // header is the thread's caption, so the header reads as a caption over
    // the chat column rather than a second chrome bar spanning the window:
    // the rail runs up to the underside of the strip, and the header stops at
    // the rail.
    //
    // The lift is done by MOVING THE POSITIONING CONTEXT, not by offsetting
    // the rail. `.context-rail` is `position: absolute; top: 0`, so making
    // `.thread-view` the containing block raises its top by exactly the
    // header's height, whatever that is. A `top: -40px` would hard-code the
    // header height, which the note on `.context-rail` warns against — these
    // two rules are what keep that promise, so changing either without the
    // other silently reintroduces the constant.
    expect(css).toMatch(
      new RegExp(`${STRIP_PLATFORMS} \\.thread-view \\{[^}]*position:\\s*relative;`)
    );
    expect(css).toMatch(
      new RegExp(
        `${STRIP_PLATFORMS} \\.thread-view__layout \\{[^}]*position:\\s*static;`
      )
    );
    // Unpinned the header clears the 48px spine; pinned it clears the panel
    // too, read from the SAME `--context-rail-effective` the chat column
    // reserves, so the header's right edge and the chat's cannot drift apart.
    //
    // Both reserves are keyed off the RAIL'S OWN classes through `:has()`, not
    // off a flag mirrored onto `.thread-view` in JSX. Six places render a
    // `.thread-view` — the thread, two launchpads, empty, pending, and search
    // — and only some mount a rail. A mirrored flag has to be threaded through
    // every one of them or the reserve is wrong: the launchpads DO mount a
    // rail, so a header that never got the flag slides under the pinned panel,
    // while search and the placeholders reserve 48px for a rail that is not
    // there. Asking for the rail directly is right for all six with nothing to
    // keep in sync, so assert the selectors name `.context-rail` and that no
    // mirrored flag comes back.
    expect(css).toContain(
      '.thread-view:has(> .thread-view__layout > .context-rail)\n  .thread-header {',
    );
    expect(css).toMatch(
      /\.thread-view:has\(> \.thread-view__layout > \.context-rail\)\s*\.thread-header \{[^}]*padding-right:\s*48px;/
    );
    expect(css).toMatch(
      /\.thread-view:has\(> \.thread-view__layout > \.context-rail\.is-pinned\)\s*\.thread-header \{[^}]*padding-right:\s*calc\(var\(--context-rail-effective, 380px\) \+ 48px\);/
    );
    expect(css).not.toContain("has-pinned-context-rail .thread-header");
  });

  it("keeps header chips from clipping when the row is squeezed", () => {
    // `.chip` sets `text-overflow: ellipsis`, but it is an `inline-flex` box
    // and `text-overflow` does not apply to flex items — a squeezed chip
    // CLIPS ("OpenAI" renders as "OpenA") instead of ellipsizing. The thread
    // title beside it is a block whose ellipsis works, and it is the long,
    // variable one, so the chips hold their size and the title yields.
    // `.thread-row__chip` already carried `flex: 0 0 auto` (with a 26ch/28%
    // cap) further down; `.chip` is the one that had nothing. Assert both, so
    // neither half can quietly go back to shrinking.
    expect(css).toMatch(
      /\.thread-header__eyebrow-row > \.chip \{[^}]*flex:\s*0 0 auto;/
    );
    expect(css).toMatch(
      /\.thread-header__eyebrow-row > \.thread-row__chip \{[^}]*flex:\s*0 0 auto;/
    );
    // Because they do not shrink, the ROW has to clip. A thread wearing
    // backend + agent + automation + approval chips runs past the header's
    // right edge once the title is squeezed to nothing, and on Windows the
    // header's right edge is the context rail — measured at 1280 with the rail
    // pinned, the last chip reached x=890 against a rail edge at 852 and
    // painted over the panel. Clipping keeps the spill inside the header.
    // `clip` with a 4px clip margin, not `overflow: hidden`, which would cut
    // the title button's 4px focus ring. Both axes: Chromium ignores
    // `overflow-clip-margin` unless both clip, and an x-only clip cut the
    // ring's left edge at the row's border.
    const eyebrowRow = extractRuleBody(css, ".thread-header__eyebrow-row");
    expect(eyebrowRow).toContain("overflow: clip;");
    expect(eyebrowRow).toContain("overflow-clip-margin: 4px;");
    expect(eyebrowRow).not.toContain("overflow: hidden;");
  });

  it("keeps the live work rail inset to match the chat column", () => {
    // The bar carries 16px side margins, so its width must leave room for
    // them (`100% - 32px`). A bare `100%` plus the margins overflows once the
    // chat column is narrower than --chat-column-max (sidebar + context rail
    // both open), ramming the bar flush against both edges while the
    // composer/transcript stay inset. (The old in-transcript "sidebar" dock
    // is gone — edited files dock to the context-rail Edits panel — so the
    // inset contract now lives on the base .live-work-rail rule.)
    const rule = extractRuleBody(css, ".live-work-rail");
    expect(rule).toContain("width: min(100% - 32px, var(--chat-column-max));");
    expect(rule).toContain("margin: 0 16px 8px;");
  });

  it("keeps hidden thread row actions from stealing row clicks", () => {
    // The actions inherit the title line's pointer transparency; each
    // hover control opts back in only while it is revealed.
    expect(extractRuleBody(css, ".thread-row__header")).toContain(
      "pointer-events: none;",
    );
    expect(
      extractRuleBody(css, ".thread-row__pin-button,\n.thread-row__overflow-button"),
    ).toContain("pointer-events: none;");
    expect(css).toMatch(
      /\.thread-row-shell:hover \.thread-row__chip--add-reaction,\s*\.thread-row__chip--add-reaction:focus-visible,\s*\.thread-row__chip--add-reaction\.is-open\s*\{[\s\S]*?pointer-events:\s*auto;[\s\S]*?\}/
    );
    expect(css).toMatch(
      /\.thread-row-shell:hover \.thread-row__overflow-button,\s*\.thread-row__overflow-button:focus-visible,\s*\.thread-row__overflow-button\[aria-expanded="true"\]\s*\{[\s\S]*?pointer-events:\s*auto;[\s\S]*?\}/
    );
  });

  it("hides thread row timestamps exactly while the kebab in their lane shows", () => {
    // Pins the FULL fade list. The last arm is ⋮ with its menu open:
    // focus has moved into the menu, so without it the time faded back
    // in under the trigger of the menu it opened. Scoped to the lane, so
    // the reaction chip and the pin, which no longer cover the time,
    // leave it alone, and a kebab-less Starting or Draft row keeps its
    // label on hover.
    expect(
      extractRuleBody(
        css,
        ".thread-row-shell:hover .thread-row__time-lane > .thread-row__time,\n"
          + ".thread-row__time-lane:has(> .thread-row__overflow-button:focus-visible) > .thread-row__time,\n"
          + ".thread-row__time-lane:has(> .thread-row__overflow-button[aria-expanded=\"true\"]) > .thread-row__time",
      ),
    ).toMatch(/opacity:\s*0;/);
    expect(css).toMatch(
      /\.thread-row-shell:hover \.thread-row__overflow-button,\s*\.thread-row__overflow-button:focus-visible,\s*\.thread-row__overflow-button\[aria-expanded="true"\]\s*\{[\s\S]*?opacity:\s*1;[\s\S]*?\}/
    );
  });

  it("keeps thread card reaction emoji the same size as picker emoji", () => {
    const baseChipIndex = css.indexOf(".thread-row__chip {");
    const reactionChipIndex = css.indexOf(
      ".thread-row__chip.thread-row__chip--reaction {"
    );
    expect(baseChipIndex).toBeGreaterThanOrEqual(0);
    expect(reactionChipIndex).toBeGreaterThan(baseChipIndex);

    const threadReactionRule = extractRuleBody(
      css,
      ".thread-row__chip.thread-row__chip--reaction"
    );
    const pickerReactionRule = extractRuleBody(css, ".reaction-picker__option");

    // The picker is a popover, so it follows the interface text size
    // (Settings → General → Appearance) while the row chip follows the sidebar's.
    // The offset is 0px on the bare :root, so at the default both draw the
    // emoji at 16px.
    expect(threadReactionRule).toContain("font-size: 16px;");
    expect(pickerReactionRule).toContain(
      "font-size: calc(16px + var(--menu-text-offset));",
    );
    expect(tokens["menu-text-offset"]).toBe("0px");
    expect(threadReactionRule).toContain("font-variant-emoji: emoji;");
    expect(pickerReactionRule).toContain("font-variant-emoji: emoji;");
  });

  it("keeps focused sticky directory summaries from painting outside the scrollport", () => {
    const headerRule = extractRuleBody(css, ".directory-row__header");

    expect(headerRule).toContain("position: sticky;");
    expect(headerRule).toContain("top: 0;");
    expect(headerRule).toContain("background: var(--bg-sidebar);");
    expect(css).toMatch(
      /\.directory-row__summary:focus,\s*\.directory-row__summary:focus-visible\s*\{[\s\S]*?outline-offset:\s*-2px;[\s\S]*?\}/
    );
  });

  // The thread row and star-map card draw their focus ring on the CARD via
  // `:has()`, because the focusable element inside them is a transparent
  // overlay button (see ThreadRow / StarMapThreadCard). That indirection is
  // exactly where a brand token drifts unnoticed: nothing else renders these
  // rings, so a wrong token or offset ships looking plausible. Both must name
  // `--focus-ring` — the semantic token, `var(--accent)` in both themes — and
  // each keeps its own offset: 2px on the sidebar row, 1px on the star-map
  // card, whose cards shingle so a wider ring bleeds onto the neighbour.
  // Changing either is a design decision; change this test in the same commit
  // so it is reviewed rather than accidental.
  it("draws both card focus rings from the focus-ring token at their own offsets", () => {
    // `extractRuleBody`, not a `[\s\S]*?` regex over the whole sheet: a lazy
    // span like that runs straight past the closing brace and can satisfy
    // itself from a LATER rule, so it passes on a wrong token. That is not
    // hypothetical — the first draft of this test did exactly that and waved
    // through a mutation to `--accent-bright` at the wrong offset.
    const rowRing = extractRuleBody(
      css,
      ".thread-row:has(.thread-row__open:focus)",
    );
    expect(rowRing).toContain("outline: 2px solid var(--focus-ring);");
    expect(rowRing).toContain("outline-offset: 2px;");

    const cardRing = extractRuleBody(
      css,
      ".star-map-card:has(.star-map-card__open:focus-visible)",
    );
    expect(cardRing).toContain("outline: 2px solid var(--focus-ring);");
    expect(cardRing).toContain("outline-offset: 1px;");
    // The star-map rule this replaced keyed off the card itself being
    // focusable. The card is a plain container now, so such a rule can never
    // match and would only mislead the next reader. (No equivalent assertion
    // for `.thread-row`: that class is still worn by a real `<button>` on
    // directory summaries, so a focus rule naming it is legitimate there.)
    expect(css).not.toMatch(/\.star-map-card:focus-visible\s*\{/);
  });

  // The card's title band has no room for an outset ring. The subthread
  // toggle and the title line's 24px controls sit 1-6px below the card's
  // outer edge (the controls overhang their 18px line by 3px at md). At their
  // old 1px and 2px offsets, every one of those rings crossed the card's
  // top edge at some title-size notch. The kebab's ring crossed it by 2px
  // at md and was drawn over the selected card's border. One shared rule
  // rings all five inset. The subthread toggle also needs its `top` to count
  // the card's border: it is positioned against the shell, whose edge is the
  // card's OUTER edge. Without the border the old absolutely positioned
  // actions cluster sat on that border at the xs notch, and even an inset
  // ring landed on the border there.
  it("keeps the thread card's title-band focus rings inside the card", () => {
    const controls = [
      ".thread-row__subthread-toggle",
      ".thread-row__pin",
      ".thread-row__pin-button",
      ".thread-row__chip--add-reaction",
      // A reaction chip shared its hover paint with focus and took no ring,
      // so the focused chip looked like the hovered one.
      ".thread-row__chip--reaction",
      ".thread-row__overflow-button",
    ];
    const sharedSelector = controls
      .map((control) => `${control}:focus-visible`)
      .join(",\n");
    const ring = extractRuleBody(css, sharedSelector);
    expect(ring).toContain("outline: 2px solid var(--focus-ring);");
    expect(ring).toContain("outline-offset: -2px;");

    // No other rule may give one of them its own ring back. Comments are
    // stripped first, because several of them name these selectors.
    const rules = css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .matchAll(/(?<selectors>[^{}]+)\{(?<body>[^{}]*)\}/g);
    for (const { groups } of rules) {
      const selectors = groups?.selectors.trim() ?? "";
      if (selectors === sharedSelector) {
        continue;
      }
      for (const control of controls) {
        if (selectors.includes(`${control}:focus-visible`)) {
          expect(groups?.body, selectors).not.toMatch(/outline/);
        }
      }
    }

    const card = extractRuleBody(css, ".thread-row");
    const cardBorder = Number(card.match(/border:\s*(\d+)px\s+solid/)?.[1]);
    const cardBlockPadding = Number(card.match(/padding:\s*(\d+)px\s/)?.[1]);
    expect(cardBorder).toBeGreaterThan(0);
    const titleBandStart = Number(
      extractRuleBody(css, ".thread-row__subthread-toggle").match(
        /top:\s*round\(calc\((\d+)px \+/,
      )?.[1],
    );
    expect(titleBandStart).toBe(cardBorder + cardBlockPadding);
  });

  it("does not pull an unpinned first directory thread under the sticky header", () => {
    // An empty pinned lane still renders its zero-height append target before
    // the first unpinned row. Its ordinary -2px start margin cancels one of
    // the two 2px flex gaps around it, but at :first-child there is no
    // leading gap. A negative start margin there reduced the row's 4px nominal
    // clearance to 2px, so the z-index 5 header covered the focus ring's 4px
    // outside reach; the first child cancels its following gap instead.
    const rowRing = extractRuleBody(
      css,
      ".thread-row:has(.thread-row__open:focus)",
    );
    const directoryDetails = extractRuleBody(css, ".directory-row__details");
    const pinDropBoundary = extractRuleBody(
      css,
      ".directory-row__pin-drop-boundary",
    );
    const leadingPinDropBoundary = extractRuleBody(
      css,
      ".directory-row__pin-drop-boundary:first-child",
    );
    const ringWidth = Number(
      rowRing.match(/outline:\s*(?<width>\d+)px\s+solid/)?.groups?.width,
    );
    const ringOffset = Number(
      rowRing.match(/outline-offset:\s*(?<offset>\d+)px/)?.groups?.offset,
    );
    const detailsTopPadding = Number(
      directoryDetails.match(/padding:\s*(?<top>\d+)px\s/)?.groups?.top,
    );

    expect(ringWidth).toBeGreaterThan(0);
    expect(ringOffset).toBeGreaterThanOrEqual(0);
    expect(detailsTopPadding).toBeGreaterThanOrEqual(ringWidth + ringOffset);
    expect(pinDropBoundary).toContain("margin-block: -2px 0;");
    expect(leadingPinDropBoundary).toContain("margin-block: 0 -2px;");
  });

  // The three focusable controls in the Star Map "View" popover: the chip that
  // opens it, each button of the layout switch, and the "Reset view" action.
  // They are ordinary `<button>`s, so they are tab-reachable whether or not
  // anyone styles the focused state — the layout switch shipped without a
  // `:focus-visible` rule at all and keyboard users simply had no idea where
  // focus was. Nothing automated caught it: axe cannot evaluate focus
  // visibility (it is not a computable property of the resting DOM), so the
  // a11y gate was green the whole time. This assertion IS the guard.
  //
  // All three name `--focus-ring` at 1px, matching the star-map card ring
  // above. Dropping one, or drifting a token/offset, is a design decision —
  // change this test in the same commit so it is reviewed, not accidental.
  it("draws every Star Map view-popover focus ring from the focus-ring token", () => {
    for (const selector of [
      ".star-map__filter-chip:focus-visible",
      ".star-map__layout-option:focus-visible",
      ".star-map__view-action:focus-visible",
    ]) {
      const ring = extractRuleBody(css, selector);
      expect(ring).toContain("outline: 2px solid var(--focus-ring);");
      expect(ring).toContain("outline-offset: 1px;");
    }
  });

  it("keeps long directory names from crowding the count and expand control", () => {
    const summaryRule = extractRuleBody(css, ".directory-row__summary");
    const summaryMetaRule = extractRuleBody(css, ".directory-row__summary-meta");

    expect(summaryRule).toContain("display: grid;");
    expect(summaryRule).toContain("grid-template-columns: minmax(0, 1fr) auto;");
    expect(summaryRule).toContain("align-items: center;");
    expect(summaryMetaRule).toContain("flex: 0 0 auto;");
  });

  // The hover "+" cluster overlays the summary's right edge and has no
  // background. Only the faded count block holds the title back from it, so
  // a directory with no counts let a long name run under the button. The
  // faded block now keeps the cluster's width; this ties that width to the
  // buttons' own, so resizing a button cannot reopen the overlap.
  it("reserves the launchpad cluster's width beside a long directory name on hover", () => {
    const pixelWidth = (selector: string) =>
      Number(extractRuleBody(css, selector).match(/\n\s*width:\s*(\d+)px;/)?.[1]);
    const buttonWidth = pixelWidth(".directory-row__launchpad-button");
    const targetsWidth = pixelWidth(".directory-row__launchpad-targets-button");
    expect(buttonWidth).toBeGreaterThan(0);
    expect(targetsWidth).toBeGreaterThan(0);

    const loneRule = extractRuleBody(
      css,
      ".directory-row__header--with-launchpad:has(.directory-row__launchpad-cluster [aria-expanded=\"true\"]) .directory-row__summary-meta",
    );
    expect(loneRule).toContain("opacity: 0;");
    expect(loneRule).toContain(`min-width: ${buttonWidth}px;`);

    const splitRule = extractRuleBody(
      css,
      ".directory-row__header--with-launchpad.directory-row__header--split:has(.directory-row__launchpad-cluster [aria-expanded=\"true\"]) .directory-row__summary-meta",
    );
    expect(splitRule).toContain(`min-width: ${buttonWidth + targetsWidth}px;`);

    // extractRuleBody reads only the selector line before `{`, which is the
    // open-menu arm. Pin the mouse and keyboard arms to the same rules.
    expect(css).toContain(
      ".directory-row__header--with-launchpad:hover .directory-row__summary-meta,\n"
        + ".directory-row__header--with-launchpad:has(.directory-row__launchpad-cluster :focus-visible) .directory-row__summary-meta,\n"
        + ".directory-row__header--with-launchpad:has(.directory-row__launchpad-cluster [aria-expanded=\"true\"]) .directory-row__summary-meta {",
    );
    expect(css).toContain(
      ".directory-row__header--with-launchpad.directory-row__header--split:hover .directory-row__summary-meta,\n"
        + ".directory-row__header--with-launchpad.directory-row__header--split:has(.directory-row__launchpad-cluster :focus-visible) .directory-row__summary-meta,\n"
        + ".directory-row__header--with-launchpad.directory-row__header--split:has(.directory-row__launchpad-cluster [aria-expanded=\"true\"]) .directory-row__summary-meta {",
    );
  });

  it("keeps a project header's machine button shown while its menu is open", () => {
    // Other machines… on a project card hangs its menu from this button as
    // the card closes. Shown only on hover or keyboard focus, the button
    // faded once the pointer left the header, and the menu hung under
    // nothing, as the row kebab's menu did before its open arm.
    expect(css).toMatch(
      /\.directory-row__header:hover \.directory-row__launchpad-cluster,\s*\.directory-row__launchpad-cluster:has\(:focus-visible\),\s*\.directory-row__launchpad-cluster:has\(\[aria-expanded="true"\]\),[^{]*\{\s*opacity:\s*1;\s*\}/,
    );
  });

  it("marks a selected row with the inset accent edge, not an inner bar", () => {
    // The edge is PwrGit's `.ref-branch-row.is-current` marker: an inset
    // shadow, clipped to the padding box, so it follows the card's corners
    // and takes no layout space. It replaced a 3px `::before` bar drawn 5px
    // inside the border. That bar shared the left gutter with the sub-thread
    // chevron and the directory-summary chevron, so it needed a per-kind
    // offset (`has-subthreads` started it at top: 30px) and a per-kind
    // suppression (`.directory-row__summary` dropped it). A bar coming back
    // would bring both workarounds with it.
    const selectedRule = extractRuleBody(css, ".thread-row.is-selected");
    expect(selectedRule).toContain("border-color: var(--accent-border);");
    expect(selectedRule).toContain("background: var(--bg-row-active);");
    expect(selectedRule).toContain("box-shadow: inset 2px 0 0 0 var(--accent);");
    expect(css).not.toMatch(/\.is-selected::before\s*[,{]/);

    // The Star Map card speaks the same selection language, but on a
    // pseudo-element: hover, the Agent's highlight ring, and the chat
    // tether each set the card's own box-shadow.
    const cardEdge = extractRuleBody(
      css,
      ".star-map-card-shell--selected .star-map-card::before",
    );
    expect(cardEdge).toContain("inset: 0;");
    expect(cardEdge).toContain("box-shadow: inset 2px 0 0 0 var(--accent);");
    expect(cardEdge).not.toContain("width:");
  });

  it("keeps thread context menu hover states visible (skipping disabled rows)", () => {
    // The `:not(:disabled)` qualifier was added so disabled menu
    // items (Move Up at top of pinned list / Move Down at bottom)
    // don't pick up the accent hover treatment — they stay muted
    // to telegraph that nothing happens on click.
    expect(css).toMatch(
      /\.thread-context-menu button:hover:not\(:disabled\),\s*\.thread-context-menu button:focus-visible:not\(:disabled\)\s*\{[\s\S]*?background:\s*var\(--accent-soft\);[\s\S]*?color:\s*var\(--accent-bright\);[\s\S]*?\}/
    );
    // Disabled state uses text-muted so the row reads as
    // "present but inert" rather than fully hidden — keeps the
    // menu height stable as the user walks the pinned list.
    const disabledRule = extractRuleBody(
      css,
      ".thread-context-menu button:disabled",
    );
    expect(disabledRule).toContain("color: var(--text-muted);");
  });

  it("elides a long Unbind conversation name instead of widening the menu", () => {
    // The platform never shrinks: it is the part that says what Unbind does.
    const platform = extractRuleBody(css, ".thread-context-menu__binding-platform");
    expect(platform).toContain("flex: none;");
    expect(platform).toContain("white-space: nowrap;");
    // `contain: inline-size` keeps the name out of the menu's intrinsic
    // width, so the menu sizes to its other rows and the name fills what is
    // left, ending in an ellipsis.
    const name = extractRuleBody(css, ".thread-context-menu__binding-name");
    expect(name).toContain("contain: inline-size;");
    expect(name).toContain("flex: 1 1 0;");
    expect(name).toMatch(/min-width: \d+ch;/);
    expect(name).toContain("overflow: hidden;");
    expect(name).toContain("text-overflow: ellipsis;");
    expect(name).toContain("white-space: nowrap;");
  });

  it("layers toast thread-chip menus above the toast stack", () => {
    const toastStackRule = extractRuleBody(css, ".app-toast-stack");
    const toastThreadMenuRule = extractRuleBody(
      css,
      ".app-notice-toast__thread-menu",
    );
    expect(readZIndex(toastThreadMenuRule)).toBeGreaterThan(
      readZIndex(toastStackRule),
    );
  });

  it("anchors both toast stack edges to the properties the placement hook reads", () => {
    // `useToastStackPlacement` works out where the stack would sit on the
    // other edge from `--app-toast-stack-edge` and `--chrome-band-h`. A
    // renamed property reads as 0 there, and jsdom lays nothing out to
    // notice. The top edge stays under the chrome band, because macOS draws
    // the traffic lights inside the window's top-left.
    const toastStackRule = extractRuleBody(css, ".app-toast-stack");
    expect(toastStackRule).toContain("--app-toast-stack-edge: 16px;");
    expect(toastStackRule).toContain("left: var(--app-toast-stack-edge);");
    expect(toastStackRule).toContain("bottom: var(--app-toast-stack-edge);");
    const topRule = extractRuleBody(css, '.app-toast-stack[data-placement="top"]');
    expect(topRule).toContain(
      "top: calc(var(--chrome-band-h) + var(--app-toast-stack-edge));",
    );
    expect(topRule).toContain("bottom: auto;");
  });

  it("scopes the Star Map window's card z-scale inside its own stacking context", () => {
    // The dedicated map window's root must open a stacking context: the
    // map's internal card z-scale runs to STAR_MAP_CARD_MAX_Z (4000), and
    // without the containment those cards would out-stack every
    // body-portaled tooltip in the window.
    const windowRule = extractRuleBody(css, ".star-map-window");
    expect(windowRule).toContain("position: relative;");
    expect(windowRule).toMatch(/z-index:\s*\d+;/);
  });

  it("gives the full-bleed Star Map window a glass drag strip that its top chrome punches through", () => {
    // macOS `hiddenInset` leaves the map with stoplights but no native
    // title-bar band, and the sky underneath is a pan handle, so the
    // transparent strip is the only place the operator can grab the window.
    // The two clusters that live inside it must opt out, or their pixels
    // fall back to window-drag hit-testing and swallow the click.
    const stripRule = extractRuleBody(css, ".star-map-window__titlebar");
    expect(stripRule).toContain("-webkit-app-region: drag;");
    expect(stripRule).toContain("position: absolute;");
    expect(stripRule).toContain("backdrop-filter:");
    // Below the top band it hosts, above the canvas.
    const bandRule = extractRuleBody(css, ".star-map__top-band");
    expect(readZIndex(stripRule)).toBeLessThan(readZIndex(bandRule));
    // The band is full width, so it is the one element in the strip that
    // must NOT opt out: a no-drag rect across the whole band would leave
    // macOS with no handle on this window at all. It passes its pointer
    // events through for the same reason - the gaps between its slots are
    // drag strip, not chrome.
    expect(bandRule).not.toContain("-webkit-app-region");
    expect(bandRule).toContain("pointer-events: none;");
    // Its slots take both back. Declared on the band's descendants rather
    // than per slot, so a control added to any slot is clickable without
    // anyone remembering this rule exists.
    expect(css).toMatch(
      /\.star-map__top-band > \*,\s*\.star-map__top-band > \* \*\s*\{[\s\S]*?-webkit-app-region:\s*no-drag;[\s\S]*?pointer-events:\s*auto;[\s\S]*?\}/,
    );
    // …except the brand lockup (mark + wordmark), which is brand, not a
    // control: on macOS pressing it must drag the window like the main
    // window's masthead brand, never start a text selection. The compound scope
    // out-specifies the band rule's universal legs, so source order is
    // free. darwin-only, because the glass strip the rule belongs to only
    // renders there — on Windows the band sits over the sky below the
    // painted titlebar, and on Linux the OS frame ignores drag regions,
    // where `pointer-events: none` alone would turn a wordmark press into
    // a canvas pan.
    const brandOverride = extractRuleBody(
      css,
      ':root[data-platform="darwin"] .star-map__chrome .brand-lockup,\n'
        + ':root[data-platform="darwin"] .star-map__chrome .brand-lockup *',
    );
    expect(brandOverride).toContain("-webkit-app-region: drag;");
    expect(brandOverride).toContain("pointer-events: none;");
    // The dedicated window locks chrome text selection at the root the way
    // `.app-shell` does — dragging across the wordmark or a chip label must
    // not paint a selection. Copyable content opts back in per component.
    // Asserted per form: a bare `toContain("user-select: none;")` is
    // satisfied by the `-webkit-` line's substring alone.
    const mapWindowRule = extractRuleBody(css, ".star-map-window");
    expect(mapWindowRule).toContain("-webkit-user-select: none;");
    expect(mapWindowRule).toMatch(/(?<!-)user-select: none;/);
    // The card-level dialogs are body-portaled and full-window, so their
    // scrim overlaps the strip's rect and would otherwise turn a
    // dismiss-click near the top into a window drag. Both are named here:
    // a second dialog that forgets the punch-out fails the same way the
    // first one would have.
    expect(css).toMatch(
      /\.star-map-intake,\s*\.star-map-intake \*,\s*\.star-map-rename,\s*\.star-map-rename \*\s*\{[\s\S]*?-webkit-app-region:\s*no-drag;[\s\S]*?\}/,
    );
    // The ⌘K jump palette is the third body-portaled overlay whose top
    // edge overlaps a drag strip — the map's glass strip, and the main
    // window's masthead/thread-header band — so it rides the same
    // punch-out rule as intake/rename.
    expect(css).toMatch(
      /\.jump-palette,\s*\.jump-palette \*,\s*\.star-map-intake,/,
    );
    // Canvas residents must NOT opt out. Every map resident — thread
    // cards, instances, cluster labels, load cards, AND the chat cards
    // with their satellites (the JSX at their render site puts them
    // INSIDE `.star-map__canvas`, whatever older comments claimed) —
    // paints below the glass in the canvas stacking context, so in the
    // band none of them is interactive. But drag regions are rect unions
    // independent of z-order, so a resident whose rect clips into the
    // band would punch an invisible card-width dead hole in the window's
    // only drag handle. That was a shipped bug: a ~200px strip next to
    // the filter chips that refused to drag the window.
    //
    // Comments are stripped first so a class named in prose cannot start
    // a match, and each token is a deliberate prefix: the ban covers
    // every BEM descendant and modifier of the family.
    const cssSansComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const canvasResident of [
      "\\.star-map-card",
      "\\.star-map-instance",
      "\\.star-map-load-card",
      "\\.star-map-chat-card",
      "\\.star-map-satellite-card",
      "\\.star-map__cluster-label",
      "\\.star-map__cluster-overflow",
    ]) {
      expect(cssSansComments).not.toMatch(
        new RegExp(
          `${canvasResident}[^{}]*\\{[^}]*-webkit-app-region:\\s*no-drag`,
        ),
      );
    }
    // The edge brightens whenever the sky moves under it — pointer pan and
    // keyboard flight alike — and the strip disappears in fullscreen, where
    // there is no window to drag.
    expect(css).toMatch(
      /\.star-map-window:has\(\.star-map__viewport\.is-panning, \.star-map\.is-flying\)\s*\.star-map-window__titlebar::before,/,
    );
    expect(css).toMatch(
      /:root\[data-fullscreen="true"\] \.star-map-window__titlebar\s*\{[\s\S]*?display:\s*none;[\s\S]*?\}/,
    );
  });

  it("gives floating Star Map cards an edge the eye can find on a black sky", () => {
    // Chat cards and their satellites float over the sky and over each
    // other. The sky is black and the card surface one step above it, so
    // a dark popover shadow alone vanishes where one card overlaps the
    // next, and a `--border-subtle` edge weighs the same as the message
    // bubbles inside the card — the operator could not see where one card
    // stopped and the next began. Both families must read the shared
    // float tokens (edge and lift treatment), and the dark theme must
    // keep the light halo that separates a card from the sky.
    for (const selector of [".star-map-chat-card", ".star-map-satellite-card"]) {
      const rule = extractRuleBody(css, selector);
      expect(rule).toContain("border: 1px solid var(--star-map-float-border);");
      expect(rule).toContain("box-shadow: var(--star-map-float-shadow);");
      expect(rule).not.toContain("var(--border-subtle)");
      expect(rule).not.toContain("var(--shadow-popover)");
    }
    const darkRoot = extractRuleBody(css, ":root");
    expect(darkRoot).toMatch(
      /--star-map-float-border:\s*color-mix\(in srgb, var\(--text-primary\) \d+%, transparent\);/,
    );
    // Inner highlight, 1px dark ring, light halo, lift shadow — in that
    // order, so the ring sits between the rim and the glow.
    expect(darkRoot).toMatch(
      /--star-map-float-shadow:\s*inset 0 0 0 1px color-mix\(in srgb, var\(--text-primary\) \d+%, transparent\),\s*0 0 0 1px color-mix\(in srgb, var\(--shadow-base\) \d+%, transparent\),\s*0 0 0 2px color-mix\(in srgb, var\(--text-primary\) \d+%, transparent\),\s*0 0 \d+px color-mix\(in srgb, var\(--text-primary\) \d+%, transparent\),\s*0 \d+px \d+px color-mix\(in srgb, var\(--shadow-base\) \d+%, transparent\);/,
    );
    // Light theme drops the glow (invisible on white) and softens the
    // ring so it does not read as a drawn outline.
    const lightRoot = extractRuleBody(css, ':root[data-theme="light"]');
    expect(lightRoot).toContain("--star-map-float-border: var(--border-strong);");
    expect(lightRoot).toMatch(/--star-map-float-shadow:\s*inset 0 0 0 1px/);
    expect(lightRoot).not.toMatch(
      /--star-map-float-shadow:[^;]*,\s*0 0 \d+px color-mix\(in srgb, var\(--text-primary\)/,
    );
  });

  it("lays the Star Map's top band out as one row its controls cannot escape", () => {
    // The band's clusters used to position themselves independently —
    // chrome pinned to the left edge, chips translated to the window's
    // centre — with nothing reserving space between them, so the chrome
    // painted over the first filter chip and swallowed its clicks. Flex
    // items cannot overlap; this is the assertion that the row stays a
    // row rather than reverting to islands.
    const bandRule = extractRuleBody(css, ".star-map__top-band");
    expect(bandRule).toContain("display: flex;");
    // Left-aligned, not centred. The filters are the same kind of control
    // as Find and View and belong beside them; a centred strip drifts with
    // the window while the chrome does not, which is what put the two on a
    // collision course. A `grid-template-columns` here means someone has
    // gone back to spacer tracks.
    expect(bandRule).not.toContain("grid-template-columns");
    expect(bandRule).not.toContain("justify-content: center;");
    // The one slot that is not in reading order: actions stay pinned right
    // whatever the left group does.
    expect(extractRuleBody(css, ".star-map__actions")).toContain(
      "margin-left: auto;",
    );

    const chromeRule = extractRuleBody(css, ".star-map__chrome");
    const filtersRule = extractRuleBody(css, ".star-map__filters");
    // Neither slot positions itself any more; the band decides where they
    // sit. A `position: absolute` creeping back into either one is the
    // regression, not a style preference.
    expect(chromeRule).not.toContain("position: absolute;");
    expect(filtersRule).not.toContain("position: absolute;");
  });

  it("degrades the Star Map's filter strip by measurement, not by breakpoint", () => {
    // Two earlier answers to a strip that does not fit were both wrong.
    // Wrapping put a second row of chips over the star field and doubled
    // the band's height; a fixed 1120px breakpoint threw the whole strip
    // away well before it had to, because the chips carry live counts and
    // the width they need is a property of the DATA (642px at one digit,
    // 668px at two, 732px at three), not of the window.
    expect(css).not.toMatch(/@media[^{]*\{\s*\.star-map__filter-strip/);
    const stripRule = extractRuleBody(css, ".star-map__filter-strip");
    expect(stripRule).toContain("flex-wrap: nowrap;");

    // The hidden rendering is taken out of FLOW, never out of layout.
    // `display: none` would zero the widths `resolveFilterFit` measures,
    // the strip would look like it fits, and the band would flip between
    // states every frame. This pair of selectors is load bearing for that
    // — and `width: max-content` is what keeps the measurement honest once
    // a chip is out of its flex row.
    const hiddenRule = extractRuleBody(
      css,
      ".star-map__filters.is-reduced .star-map__filter-chip.is-dropped,\n"
        + ".star-map__filters.is-collapsed .star-map__filter-strip",
    );
    expect(hiddenRule).toContain("visibility: hidden;");
    expect(hiddenRule).toContain("position: absolute;");
    expect(hiddenRule).toContain("width: max-content;");
    expect(hiddenRule).not.toContain("display: none;");

    // The strip clips a row that has outgrown it, but the clip edge falls
    // exactly on the first and last chip's box and the focus ring is drawn
    // OUTSIDE that box (2px at `outline-offset: 1px`). With plain
    // `overflow: hidden` the ring on the edge chips lost its outer 3px —
    // measured as three fully blank pixel columns where the accent should
    // be — and no axe rule covers it.
    expect(stripRule).toContain("overflow: clip;");
    expect(stripRule).toContain("overflow-clip-margin: 4px;");
    expect(stripRule).not.toContain("overflow: hidden;");

    // The collapsed menu is the only thing that appears rather than
    // disappears, so it is hidden by default and shown by the state class.
    expect(extractRuleBody(css, ".star-map__filter-menu")).toContain(
      "display: none;",
    );
    expect(
      extractRuleBody(
        css,
        ".star-map__filters.is-collapsed .star-map__filter-menu",
      ),
    ).toContain("display: block;");
  });

  it("right-aligns the keyboard shortcut hint chip on context menu items", () => {
    // The `__shortcut` chip is the discoverability surface for
    // the otherwise-invisible Cmd+(Shift+)Arrow reorder shortcut.
    // Visual contract: muted color by default, tracks the parent
    // button's accent color on hover so it doesn't drop out of
    // the highlighted row.
    const shortcutRule = extractRuleBody(
      css,
      ".thread-context-menu__shortcut",
    );
    expect(shortcutRule).toContain("margin-left: auto;");
    expect(shortcutRule).toContain("color: var(--text-muted);");
    expect(css).toMatch(
      /\.thread-context-menu button:hover:not\(:disabled\) \.thread-context-menu__shortcut,\s*\.thread-context-menu button:focus-visible:not\(:disabled\) \.thread-context-menu__shortcut\s*\{[\s\S]*?color:\s*var\(--accent-bright\);[\s\S]*?\}/
    );
  });

  it("keeps composer autocomplete visually separated from transcript surfaces", () => {
    const autocompleteRule = extractRuleBody(css, ".composer__autocomplete");
    const directoryAutocompleteRule = extractRuleBody(
      css,
      ".composer__autocomplete--directories",
    );
    const hashAutocompleteRule = extractRuleBody(
      css,
      ".composer__autocomplete--hash-references",
    );
    const directoryOptionRule = extractRuleBody(
      css,
      ".composer__autocomplete--directories .composer__autocomplete-option:not(.composer__autocomplete-option--action)",
    );
    const directoryMetaRule = extractRuleBody(
      css,
      ".composer__autocomplete--directories .composer__autocomplete-meta",
    );

    expect(autocompleteRule).toContain("border: 1px solid var(--border-strong);");
    expect(autocompleteRule).toContain("background: var(--bg-panel-elevated);");
    expect(autocompleteRule).toContain(
      "inset 0 0 0 1px color-mix(in srgb, var(--text-primary) 6%, transparent)",
    );
    expect(autocompleteRule).not.toContain("background: rgba(10, 10, 10, 0.98);");
    expect(directoryAutocompleteRule).toContain("right: auto;");
    expect(directoryAutocompleteRule).toContain("width: min(100%, 440px);");
    expect(hashAutocompleteRule).toContain("right: auto;");
    expect(hashAutocompleteRule).toContain("width: min(100%, 440px);");
    expect(directoryAutocompleteRule).toContain(
      "border-color: var(--border-subtle);",
    );
    expect(directoryAutocompleteRule).toContain(
      "box-shadow: var(--shadow-popover);",
    );
    expect(directoryOptionRule).toContain(
      "grid-template-columns: minmax(0, 160px) minmax(0, 1fr);",
    );
    // 38px at the default interface text size; the row grows with the
    // menu axis so larger text still fits.
    expect(directoryOptionRule).toContain(
      "min-height: calc(38px + var(--menu-row-offset));",
    );
    expect(tokens["menu-row-offset"]).toBe("0px");
    expect(directoryMetaRule).toContain("text-align: right;");
    expect(directoryMetaRule).toContain("white-space: nowrap;");
  });

  it("locks composer height contract — compact when empty, grows, capped at min(280px, 34vh)", () => {
    // Issue #240 follow-up: the composer's min-height is the
    // empty-state floor; max-height is the clamp the editor scrolls
    // inside once the user has typed enough to fill it. Both values
    // are visual contracts — bumping min-height back up steals
    // transcript reading area; lifting max-height above the cap
    // pushes the picker rows off-screen on shorter viewports. Lock
    // them so a future innocuous-looking edit doesn't undo the
    // intent.
    //
    // 48px is the exact one-line height: 14px text at line-height 1.6
    // (22.4px) + 12px padding top and bottom + 1px border each side
    // ≈ 48.4px. It was 56px, which overshot by ~8px — and because the
    // editor text is top-aligned, that surplus rendered entirely
    // BELOW the caret line, so the empty composer read as 12px above
    // the text and ~19.6px below. The floor must never exceed the
    // natural one-line height or the asymmetry comes back.
    //
    // The cap gained a window-relative half. 280px is 44% of the pane at
    // the app's own 640px minimum window height, tall enough that a full
    // draft could still put the send controls past `.thread-view`'s
    // `overflow: hidden` edge with everything above the composer already
    // collapsed. Both halves are locked: dropping the fixed one lets the
    // editor grow past the design cap on a tall display, and dropping the
    // `vh` one brings the short-window overflow back.
    //
    // The editor text size is an operator axis (Settings → General →
    // Fonts), so the floor is derived from it: one line rounded DOWN, plus
    // the padding, plus the border. Rounding down is what keeps it at or
    // under the natural line at every notch; at the 14px default it is the
    // 48px above.
    const tiptapRule = extractRuleBody(css, ".composer-tiptap-input");
    const floor = (extra: number) => new RegExp(
      "min-height:\\s*calc\\(round\\(down,\\s*var\\(--editor-text-size\\)\\s*\\*\\s*1\\.6,"
        + `\\s*1px\\)\\s*\\+\\s*${extra}px\\);`,
    );
    expect(tiptapRule).toMatch(floor(26));
    expect(tiptapRule).toMatch(/line-height:\s*1\.6;/);
    expect(tiptapRule).toMatch(/max-height:\s*min\(280px,\s*34vh\);/);
    expect(tiptapRule).toMatch(/overflow-y:\s*auto;/);

    // The inner editor's min-height tracks the outer container's
    // (-2 for the 1px border on each side of the wrapper) so the
    // editor visually fills the wrapper at the empty-state floor.
    const editorRule = extractRuleBody(css, ".composer-tiptap-input__editor");
    expect(editorRule).toMatch(floor(24));

    const sizes = [...css.matchAll(/--editor-text-size:\s*([0-9.]+)px;/g)].map(
      ([, size]) => Number(size),
    );
    // The :root default first, then the four notches.
    expect(sizes).toHaveLength(5);
    expect(sizes[0]).toBe(14);
    expect(Math.floor(sizes[0]! * 1.6) + 26).toBe(48);
    expect(Math.floor(sizes[0]! * 1.6) + 24).toBe(46);
    for (const size of sizes) {
      expect(Math.floor(size * 1.6) + 26, `${size}px floor`).toBeLessThanOrEqual(
        size * 1.6 + 26,
      );
    }

    // The dead `<textarea>` variant (`.composer__input`) used to be
    // pinned here too, on the theory that it shared the floor. It had
    // no renderer references and its floor never applied (a textarea
    // sizes from `rows`, default 2), so the rule is gone. Assert it
    // stays gone rather than silently growing a second, unrendered
    // height contract to keep in sync.
    expect(css).not.toContain(".composer__input {");
  });

  it("uses --accent (not --accent-bright) for every brand-accent mark", () => {
    // The visual brand `Pwr<accent>Agent</accent>` reads identically
    // wherever it appears (main sidebar, Settings nav, Activity
    // window titlebar). Picking --accent-bright instead of --accent
    // produced a mismatched lighter shade in the Activity window
    // — caught visually only after the window shipped.
    //
    // Lock the contract: every `__brand-accent` rule must use
    // `var(--accent)`. If a future window/strip needs a different
    // accent, change THIS test deliberately along with the rule.
    const brandAccentSelectors = [
      ".sidebar__brand-accent",
      ".settings-nav__brand-accent",
      ".activity-titlebar__brand-accent",
    ];
    for (const selector of brandAccentSelectors) {
      const rule = extractRuleBody(css, selector);
      expect(rule, `${selector} must use var(--accent)`).toContain(
        "color: var(--accent);",
      );
      expect(rule, `${selector} must NOT use var(--accent-bright)`).not.toContain(
        "color: var(--accent-bright);",
      );
    }
  });

  it("draws one brand lockup on the Pwr-family title-strip spec", () => {
    // Family spec (PwrGit/PwrAgent/PwrSnap, docs/chrome-title-strip.md): the
    // app-icon mark in `--accent`, 8px to the wordmark, `700 17px/1` at
    // -0.01em. The lockup carries the accent so the mark's `currentColor` is
    // the UI orange, never the icon's #e8743a.
    const lockup = extractRuleBody(css, ".brand-lockup");
    expect(lockup).toContain("color: var(--accent);");
    expect(lockup).toContain("gap: 8px;");
    expect(lockup).toContain("align-items: center;");

    const wordmarks = [
      ".sidebar__brand",
      ".settings-nav__brand",
      ".activity-titlebar__brand",
    ];
    for (const selector of wordmarks) {
      const rule = extractRuleBody(css, selector);
      expect(rule, `${selector} stem`).toContain("color: var(--text-primary);");
      expect(rule, `${selector} size`).toContain("font-size: 17px;");
      expect(rule, `${selector} weight`).toContain("font-weight: 700;");
      expect(rule, `${selector} leading`).toContain("line-height: 1;");
      expect(rule, `${selector} tracking`).toContain("letter-spacing: -0.01em;");
    }
    // The hidden-sidebar masthead once shrank the relocated wordmark to 15px,
    // so the brand changed size when the sidebar toggled.
    expect(css).not.toMatch(/\.thread-header__masthead \.sidebar__brand\s*\{/);

    // Text centres by cap height, chevrons by x-height. A flex-centred line
    // box puts the capitals wherever the font's ascent and descent do.
    // The selector list of a grouped rule, minus the comment above it.
    // Anchored at a rule boundary: unanchored, `[^{}]+` retried from every
    // character of the stylesheet.
    const groupedSelectors = (declaration: string): string[] => {
      const match = new RegExp(`(?:^|[{}])([^{}]+)\\{\\s*${declaration}\\s*\\}`).exec(css);
      expect(match, `app.css should group \`${declaration}\``).not.toBeNull();
      return match![1].split("*/").pop()!.split(",").map((part) => part.trim());
    };
    const capSelectors = groupedSelectors("text-box: trim-both cap alphabetic;");
    for (const selector of [
      ...wordmarks,
      ".thread-header__compact-title",
      ".settings-titlebar__current",
      ".activity-titlebar__current",
    ]) {
      expect(capSelectors, `${selector} should trim to its cap height`).toContain(selector);
    }
    expect(groupedSelectors("text-box: trim-both ex alphabetic;")).toEqual([
      ".thread-header__separator",
      ".settings-titlebar__separator",
      ".activity-titlebar__separator",
    ]);
  });

  it("`SettingsSection` and `SettingsPathRow` chips share the same tone CSS modifiers", () => {
    // Both primitives now consume the shared `SettingsChipTone` enum
    // (default | muted | ok | err | warn). Lock the CSS rules so a
    // future PR that adds a new tone to one primitive can't silently
    // skip the other.
    for (const tone of ["ok", "err", "warn"] as const) {
      expect(
        css,
        `.settings-card__chip--${tone} should be defined`,
      ).toMatch(new RegExp(`\\.settings-card__chip--${tone}\\s*\\{`));
      expect(
        css,
        `.settings-pathrow__chip--${tone} should be defined`,
      ).toMatch(new RegExp(`\\.settings-pathrow__chip--${tone}\\s*\\{`));
    }
  });

  it("lets SettingsSection own the archive section header divider", () => {
    // Archive rows live directly inside a SettingsSection body. Adding
    // a second top border to the thread container stacks with the
    // SettingsSection header divider and makes the pane visibly heavier
    // than neighboring settings panes.
    expect(css).not.toMatch(
      /\.settings-archive-project__threads\s*\{[\s\S]*?border-top:/,
    );
  });

  it("keeps Activity and Settings titlebar breadcrumbs visually identical", () => {
    // The Activity window's titlebar mirrors the Settings overlay's
    // right-pane titlebar — same eyebrow color, same separator
    // color, same current-segment color, same breadcrumb container
    // styling. Drift between the two reads as a visual bug.
    const settingsBreadcrumb = extractRuleBody(
      css,
      ".settings-titlebar__breadcrumb",
    );
    const activityBreadcrumb = extractRuleBody(
      css,
      ".activity-titlebar__breadcrumb",
    );
    for (const fragment of [
      "color: var(--text-muted);",
      "font-size: 12px;",
      "font-weight: var(--font-weight-medium);",
      "gap: 6px;",
    ]) {
      expect(settingsBreadcrumb).toContain(fragment);
      expect(activityBreadcrumb).toContain(fragment);
    }

    const settingsEyebrow = extractRuleBody(css, ".settings-titlebar__eyebrow");
    const activityEyebrow = extractRuleBody(css, ".activity-titlebar__eyebrow");
    expect(settingsEyebrow).toContain("color: var(--accent);");
    expect(activityEyebrow).toContain("color: var(--accent);");
    expect(activityEyebrow).not.toContain("color: var(--text-muted);");

    const settingsSeparator = extractRuleBody(
      css,
      ".settings-titlebar__separator",
    );
    const activitySeparator = extractRuleBody(
      css,
      ".activity-titlebar__separator",
    );
    expect(settingsSeparator).toContain("color: var(--text-muted);");
    expect(activitySeparator).toContain("color: var(--text-muted);");
    expect(activitySeparator).not.toContain("color: var(--text-subtle);");

    const settingsCurrent = extractRuleBody(css, ".settings-titlebar__current");
    const activityCurrent = extractRuleBody(css, ".activity-titlebar__current");
    expect(settingsCurrent).toContain("color: var(--text-primary);");
    expect(activityCurrent).toContain("color: var(--text-primary);");
  });

  it("drops titlebar stoplight gutters outside macOS and Windows", () => {
    const activityTitlebar = extractRuleBody(css, ".activity-titlebar");
    const sidebarMasthead = extractRuleBody(css, ".sidebar__masthead");
    const settingsMasthead = extractRuleBody(css, ".settings-nav__masthead");

    // Only the horizontal gutters are this test's subject. The top value is
    // 0 on all three because they centre their content in `--chrome-band-h`
    // instead of padding it down; see macos-window-chrome.test.ts.

    expect(activityTitlebar).toContain("padding: 0 14px 0 96px;");
    expect(sidebarMasthead).toContain("padding: 0 0 0 80px;");
    // The Settings nav runs its rows in the narrower 8px lane rather than the
    // sidebar's 16px rail, so its masthead pads 88px to put the brand at the
    // same x≈96. Both numbers must move together or the two brands drift.
    expect(settingsMasthead).toContain("padding: 0 0 0 88px;");
    expect(css).toMatch(
      /:root\[data-platform\]:not\(\[data-platform="darwin"\]\):not\(\[data-platform="win32"\]\)\s*\.activity-titlebar\s*\{[\s\S]*?padding-left:\s*14px;[\s\S]*?\}/,
    );
    // On Windows the aux windows are frameless with the OS caption buttons at
    // the top-right, so .activity-titlebar drops the left stoplight gutter and
    // instead reserves the caption-button width on the right.
    expect(css).toMatch(
      /:root\[data-platform="win32"\]\s*\.activity-titlebar\s*\{[\s\S]*?padding-left:\s*14px;[\s\S]*?padding-right:\s*var\(--win-caption-w[\s\S]*?\}/,
    );
    // On Linux the aux windows are frameless too, painting WindowControls as
    // flex children at the right edge — 10px right inset and --bg-sidebar fill
    // matching the main window's `.app-titlebar`.
    expect(css).toMatch(
      /:root\[data-platform="linux"\]\s*\.activity-titlebar\s*\{[\s\S]*?padding-left:\s*14px;[\s\S]*?padding-right:\s*10px;[\s\S]*?background:\s*var\(--bg-sidebar\);[\s\S]*?\}/,
    );
    // Caption controls must never squish when a narrow auxiliary window has a
    // long breadcrumb.
    expect(extractRuleBody(css, ".app-titlebar__controls")).toContain(
      "flex: 0 0 auto;",
    );
    // Star Map renders `.activity-titlebar` on both strip platforms, so hide
    // its duplicate in-sky BrandLockup there.
    expect(css).toMatch(
      new RegExp(
        `${STRIP_PLATFORMS}\\s*\\.star-map__chrome\\s+\\.brand-lockup\\s*\\{[\\s\\S]*?display:\\s*none;[\\s\\S]*?\\}`,
      ),
    );
    // Storage Maintenance must not style every descendant `<button>` broadly
    // or it overrides `.app-titlebar__control` in the frameless Linux strip.
    const storageCss = readFileSync(
      path.resolve(testDir, "../../features/storage-maintenance/storage-maintenance.css"),
      "utf8",
    );
    expect(storageCss).not.toMatch(/\.storage-maintenance\s+button\s*\{/);
    // The main sidebar masthead drops the stoplight gutter on every non-macOS
    // platform: there are no stoplights to clear. On the strip platforms it is
    // hidden outright (its wordmark + action buttons moved into the custom
    // .app-titlebar strip), so the `padding-left: 0` only ever paints on a
    // platform that paints neither — which is why both rules are asserted.
    expect(css).toMatch(
      /:root\[data-platform\]:not\(\[data-platform="darwin"\]\)\s*\.sidebar__masthead\s*\{[\s\S]*?padding-left:\s*0;[\s\S]*?\}/,
    );
    expect(css).toMatch(
      new RegExp(
        `${STRIP_PLATFORMS}\\s*\\.sidebar__masthead\\s*\\{[\\s\\S]*?display:\\s*none;[\\s\\S]*?\\}`
      ),
    );
    // Same drop, except the Settings nav keeps its 8px lane inset — that
    // 8px is the row lane, not a stoplight reservation, and it puts the
    // brand at x=16 exactly where the main sidebar's lands off macOS.
    expect(css).toMatch(
      /:root\[data-platform\]:not\(\[data-platform="darwin"\]\):not\(\[data-platform="win32"\]\)\s*\.settings-nav__masthead\s*\{[\s\S]*?padding-left:\s*8px;[\s\S]*?\}/,
    );
    // Settings and Automations use the same painted title strip as the main
    // shell, so their in-nav wordmarks would duplicate the one visible there.
    expect(css).toMatch(
      new RegExp(
        `${STRIP_PLATFORMS}\\s*:is\\(\\.settings-screen,\\s*\\.automations-screen\\)\\s*\\.settings-nav__masthead\\s*\\{[\\s\\S]*?display:\\s*none;[\\s\\S]*?\\}`
      ),
    );
  });

  it("mirrors thread-row drop-indicator + recents divider tokens for directory pinning", () => {
    // Plan 2026-05-09-002 Units L + P. The directory-pin CSS is
    // explicitly a steal-the-pattern of the thread-pin CSS: the
    // drop-indicator pseudo-elements on `.directory-row__header`
    // mirror `.thread-row-shell.is-drop-target-*`, and the
    // `.directories-pinned-divider` rules mirror
    // `.recents-pinned-divider` token-for-token (only the label
    // text differs). If a future PR retunes the thread-pin look
    // without touching the directory-pin look, the brand starts
    // drifting between the Recents and Directories lenses. Lock
    // the token parity so that kind of drift is caught at PR
    // time, not visually after merge.
    const draggableRule = extractRuleBody(
      css,
      ".directory-row__header.is-draggable",
    );
    expect(draggableRule).toContain("cursor: grab;");
    const activeRule = extractRuleBody(
      css,
      ".directory-row__header.is-draggable:active",
    );
    expect(activeRule).toContain("cursor: grabbing;");

    // Drop-indicator pseudo-elements: 3px accent bar with shadow,
    // positioned above (before) / below (after) the directory
    // section. A folder drag folds the list to its headers first,
    // so the section is one header tall while the line shows.
    expect(css).toMatch(
      /\.directory-row\.is-drop-target-before::before,\s*\.directory-row\.is-drop-target-after::after\s*\{[\s\S]*?height:\s*3px;[\s\S]*?background:\s*var\(--accent\);[\s\S]*?\}/,
    );
    expect(css).toMatch(
      /\.directory-row\.is-drop-target-before::before\s*\{[\s\S]*?top:\s*-3px;[\s\S]*?\}/,
    );
    expect(css).toMatch(
      /\.directory-row\.is-drop-target-after::after\s*\{[\s\S]*?bottom:\s*-3px;[\s\S]*?\}/,
    );

    // The pinned-directories divider must read identically to the
    // Recents pinned divider — same layout, same color, same
    // active state. Compare rule bodies token-for-token.
    const recentsDivider = extractRuleBody(css, ".recents-pinned-divider");
    const directoriesDivider = extractRuleBody(
      css,
      ".directories-pinned-divider",
    );
    for (const fragment of [
      "display: flex;",
      "gap: 8px;",
      "margin: 2px 6px;",
      "color: var(--text-muted);",
      "font-size: 11px;",
      "font-weight: 600;",
      "text-transform: uppercase;",
    ]) {
      expect(recentsDivider).toContain(fragment);
      expect(directoriesDivider).toContain(fragment);
    }

    // The Unpinned disclosure reuses the divider primitive.
    // A late `font:` shorthand would reset the inherited 11px divider
    // size to the sidebar row size, making this label visibly oversized.
    const directoryThreadsDivider = extractRuleBody(
      css,
      ".directory-row__thread-divider",
    );
    expect(directoryThreadsDivider).not.toMatch(/(?:^|\s)font\s*:/);
    expect(directoryThreadsDivider).toContain("font-family: inherit;");

    const recentsActive = extractRuleBody(
      css,
      ".recents-pinned-divider.is-drop-target",
    );
    const directoriesActive = extractRuleBody(
      css,
      ".directories-pinned-divider.is-drop-target",
    );
    expect(recentsActive).toContain("color: var(--accent-bright);");
    expect(directoriesActive).toContain("color: var(--accent-bright);");

    // Active-state pseudo-elements turn the rule strands into the
    // 3px accent bar.
    expect(css).toMatch(
      /\.directories-pinned-divider\.is-drop-target::before,\s*\.directories-pinned-divider\.is-drop-target::after\s*\{[\s\S]*?height:\s*3px;[\s\S]*?background:\s*var\(--accent\);[\s\S]*?\}/,
    );
  });

  it("wraps long unbroken strings inside inline `code` spans instead of forcing horizontal scroll", () => {
    // A pasted long URL inside single backticks renders as
    // `<code class="transcript-message__code">…</code>`. The element is
    // `display: inline-block` for the padded chip look, which by default
    // sizes to its intrinsic content width — so an unbroken URL stretches
    // the inline-block past the message column and pushes the surrounding
    // transcript into horizontal scroll.
    //
    // Lock `overflow-wrap: anywhere;` on the inline code chip so the
    // browser is allowed to break the string at any character when it
    // would otherwise overflow, and pair it with `max-width: 100%;` so
    // the chip cannot exceed the message column.
    const inlineCodeRule = extractRuleBody(css, ".transcript-message__code");
    expect(inlineCodeRule).toContain("overflow-wrap: anywhere;");
    expect(inlineCodeRule).toContain("max-width: 100%;");
    expect(inlineCodeRule).toContain("direction: ltr;");
    expect(inlineCodeRule).toContain("unicode-bidi: isolate;");

    const codeblockRule = extractRuleBody(css, ".transcript-codeblock");
    expect(codeblockRule).toContain("direction: ltr;");
    expect(codeblockRule).toContain("unicode-bidi: isolate;");

    const diffRule = extractRuleBody(css, ".transcript-diff");
    expect(diffRule).toContain("direction: ltr;");
    expect(diffRule).toContain("unicode-bidi: isolate;");

    const diffPathRule = extractRuleBody(css, ".transcript-diff__path");
    expect(diffPathRule).toContain("direction: ltr;");
    expect(diffPathRule).toContain("unicode-bidi: isolate;");

    const intralineRule = extractRuleBody(css, ".transcript-diff__intraline");
    expect(intralineRule).toContain("padding: 0;");
  });

  it("overlays the inline code copy affordance on hover and keyboard focus", () => {
    const inlineCodeWrapperRule = extractRuleBody(
      css,
      ".transcript-message__inline-code",
    );
    expect(inlineCodeWrapperRule).toContain("position: relative;");
    expect(inlineCodeWrapperRule).toContain("max-width: 100%;");
    expect(inlineCodeWrapperRule).toContain("isolation: isolate;");
    expect(inlineCodeWrapperRule).toContain("direction: ltr;");
    expect(inlineCodeWrapperRule).toContain("unicode-bidi: isolate;");
    expect(inlineCodeWrapperRule).toContain("vertical-align: baseline;");

    const inlineCopyRule = extractRuleBody(css, ".transcript-copy-button--inline");
    expect(inlineCopyRule).toContain("opacity: 1;");
    expect(inlineCopyRule).toContain("background: transparent;");
    expect(inlineCopyRule).not.toContain("vertical-align: text-bottom;");
    expect(css).not.toMatch(
      /\.transcript-message__inline-code \.transcript-message__code\s*\{/,
    );

    const inlineIconRule = extractRuleBody(
      css,
      ".transcript-copy-button--inline::before",
    );
    expect(inlineIconRule).toContain("inset-inline-end: 6px;");

    const inlineOverlayRule = extractRuleBody(
      css,
      ".transcript-copy-button--inline::after",
    );
    expect(inlineOverlayRule).toContain("inset-inline-end: 0;");
    expect(inlineOverlayRule).toContain("border: 1px solid var(--border-subtle);");
    expect(inlineOverlayRule).toContain(
      "background: color-mix(in srgb, var(--bg-panel-elevated) 92%, transparent);",
    );

    expect(css).toMatch(
      /\.transcript-copy-button--inline:focus-visible,\s*\.transcript-copy-button--inline:focus-visible:not\(\[data-focus-origin="pointer"\]\)\s*\{[\s\S]*?outline:\s*none;[\s\S]*?\}/,
    );
    expect(css).toMatch(
      /\.transcript-copy-button--inline:hover::before,\s*\.transcript-copy-button--inline:focus-visible:not\(\[data-focus-origin="pointer"\]\)::before,[\s\S]*?\{[\s\S]*?opacity:\s*1;[\s\S]*?\}/,
    );
    expect(css).toMatch(
      /\.transcript-copy-button--inline:hover::after,\s*\.transcript-copy-button--inline:focus-visible:not\(\[data-focus-origin="pointer"\]\)::after,[\s\S]*?\{[\s\S]*?border-color:\s*var\(--accent-border\);[\s\S]*?opacity:\s*1;[\s\S]*?\}/,
    );

    const assistantRule = extractRuleBody(css, ".transcript-message--assistant");
    expect(assistantRule).toContain("width: 100%;");
    expect(assistantRule).toContain("max-width: 100%;");
  });

  it("wraps fenced code blocks the same way the composer does", () => {
    // The composer's `<pre>` uses `white-space: pre-wrap` so a pasted
    // long line wraps inside the input rather than scrolling. The
    // transcript previously rendered fenced blocks with
    // `overflow-x: auto` + `white-space: pre`, which meant the same
    // text the user typed in the composer rendered with horizontal
    // scroll once it landed in the transcript. Mirror the composer:
    // `pre-wrap` preserves newlines + indentation but lets soft lines
    // wrap, and `overflow-wrap: anywhere` lets unbroken strings (URLs,
    // long identifiers) break at any character. The inner `<code>`
    // inherits both so its `white-space: pre` default doesn't override
    // the pre's wrap.
    const preRule = extractRuleBody(css, ".transcript-message__pre");
    expect(preRule).toContain("white-space: pre-wrap;");
    expect(preRule).toContain("overflow-wrap: anywhere;");
    expect(preRule).not.toContain("overflow-x: auto;");

    const preCodeRule = extractRuleBody(css, ".transcript-message__pre code");
    expect(preCodeRule).toContain("white-space: inherit;");
    expect(preCodeRule).toContain("overflow-wrap: inherit;");
    expect(preCodeRule).not.toContain("white-space: pre;");
  });

  it("wraps unbroken plain-text runs in transcript paragraphs and lists instead of overflowing the chat column", () => {
    // A monitor-subagent report pasted a pnpm progress separator — an
    // 80-char unbroken `++++…` run — into a user message. The run lands
    // as plain text in `<p class="transcript-message__paragraph">`
    // (remark-breaks keeps the surrounding log lines in one paragraph),
    // and an unbroken run has no soft break opportunities. Unlike the
    // inline-code chip and fenced-pre paths locked above, the paragraph
    // and list rules declare no overflow-wrap, so the run renders at its
    // intrinsic width, escapes the .transcript-message card edge, and
    // forces a horizontal scrollbar on the entire transcript.
    //
    // Lock `overflow-wrap: anywhere;` on both plain-text containers
    // (the property inherits, so `<li>` children of __list pick it up).
    // It is deliberately NOT placed on a shared ancestor like
    // .transcript-message__text: inherited overflow-wrap reaches table
    // cells too, where `anywhere` changes min-content sizing and would
    // defeat the wide-table horizontal scroll affordance.
    const paragraphRule = extractRuleBody(css, ".transcript-message__paragraph");
    expect(paragraphRule).toContain("overflow-wrap: anywhere;");

    const listRule = extractRuleBody(css, ".transcript-message__list");
    expect(listRule).toContain("overflow-wrap: anywhere;");
  });

  it("styles GFM task lists, footnotes, and dynamic ordered-list gutters with theme tokens and logical properties", () => {
    const listRule = extractRuleBody(css, ".transcript-message__list");
    expect(listRule).toContain("padding-inline-start: var(--list-gutter);");
    expect(listRule).not.toContain("padding-left:");

    const orderedListRule = extractRuleBody(css, "ol.transcript-message__list");
    expect(orderedListRule).toContain("--list-gutter: 20px;");
    expect(orderedListRule).toContain("padding-inline-start: var(--list-gutter);");
    expect(orderedListRule).not.toContain("padding-left:");
    expect(extractRuleBody(css, "ol.transcript-message__list > li::marker"))
      .toContain("font-variant-numeric: tabular-nums;");

    expect(extractRuleBody(css, ".thread-markdown .task-list-item"))
      .toContain("list-style-type: none;");
    const unorderedTaskListRule = extractRuleBody(
      css,
      ".thread-markdown ul.transcript-message__list.contains-task-list",
    );
    expect(unorderedTaskListRule).toContain("padding-inline-start: 22px;");
    expect(unorderedTaskListRule).not.toContain("padding-left:");
    const orderedTaskListRule = extractRuleBody(
      css,
      ".thread-markdown ol.transcript-message__list.contains-task-list",
    );
    expect(orderedTaskListRule).toContain("--list-gutter: 22px;");
    expect(orderedTaskListRule).not.toContain("padding-left:");
    expect(orderedTaskListRule).not.toContain("padding-inline-start:");
    const taskCheckboxRule = extractRuleBody(
      css,
      '.thread-markdown .task-list-item > input[type="checkbox"],\n.thread-markdown .task-list-item > p:first-child > input[type="checkbox"]',
    );
    expect(taskCheckboxRule).toContain("margin-inline-start: -22px;");
    expect(taskCheckboxRule).toContain("margin-inline-end: 4px;");
    const taskChecked = extractRuleBody(
      css,
      '.thread-markdown .task-list-item > input[type="checkbox"]:checked,\n.thread-markdown .task-list-item > p:first-child > input[type="checkbox"]:checked',
    );
    expect(taskChecked).toContain("background: var(--accent-fill);");
    const taskCheckmark = extractRuleBody(
      css,
      '.thread-markdown .task-list-item > input[type="checkbox"]:checked::after,\n.thread-markdown .task-list-item > p:first-child > input[type="checkbox"]:checked::after',
    );
    expect(taskCheckmark).toContain("var(--button-text)");

    const footnotesSection = extractRuleBody(css, ".thread-markdown section[data-footnotes]");
    expect(footnotesSection).toContain("border-top: 1px solid var(--border-subtle);");
    expect(footnotesSection).toContain("color: var(--text-secondary);");
    expect(extractRuleBody(css, ".thread-markdown section[data-footnotes] > .sr-only"))
      .toContain("overflow: hidden;");
    expect(extractRuleBody(css, ".thread-markdown a[data-footnote-ref]"))
      .toContain("font-variant-numeric: tabular-nums;");
    const footnoteBackref = extractRuleBody(css, ".thread-markdown a[data-footnote-backref]");
    expect(footnoteBackref).toContain("color: var(--text-muted);");
    expect(footnoteBackref).toContain("margin-inline-start: 4px;");
    expect(footnoteBackref).not.toContain("margin-left:");
  });

  it("wraps long markdown table headers, label cells, and unbroken cell text without cell-to-cell overflow", () => {
    // Pairing `max-width` with `white-space: nowrap` on table cells causes
    // Chromium's TablesNG to cap the cell box at `max-width` while painting
    // non-wrapping inline content across the border onto the adjacent cell.
    const cellRule = extractRuleBody(css, ".thread-markdown__th,\n.thread-markdown__td");
    expect(cellRule).toContain("overflow-wrap: break-word;");

    const headerBodies = [
      ...css.matchAll(/(?:^|\n)\.thread-markdown__th\s*\{([^}]*)\}/g),
    ].map((match) => match[1] ?? "");
    expect(headerBodies.length).toBeGreaterThan(0);
    for (const body of headerBodies) {
      expect(body).not.toMatch(/white-space:\s*nowrap;/);
    }

    const labelRule = extractRuleBody(
      css,
      ".thread-markdown__th[data-col-kind=\"label\"],\n.thread-markdown__td[data-col-kind=\"label\"]",
    );
    expect(labelRule).toContain("max-width: 36ch;");
    expect(labelRule).not.toMatch(/white-space:\s*nowrap;/);
    expect(labelRule).not.toMatch(/min-width:\s*max-content;/);

    const codeRule = extractRuleBody(
      css,
      ".thread-markdown__th .transcript-message__code,\n.thread-markdown__td .transcript-message__code",
    );
    expect(codeRule).toContain("display: inline;");
    expect(codeRule).toContain("white-space: normal;");
    expect(codeRule).toContain("overflow-wrap: anywhere;");

    const linkRule = extractRuleBody(
      css,
      ".thread-markdown__th .transcript-message__link,\n.thread-markdown__td .transcript-message__link",
    );
    expect(linkRule).toContain("overflow-wrap: anywhere;");

    // `tag` columns use `width: 1%` and rely on `white-space: nowrap` to keep
    // min-content equal to the tag/header width; inline code or links inside
    // them must not inherit `white-space: normal; overflow-wrap: anywhere` and
    // collapse the column to a single character wide.
    const tagInlineRule = extractRuleBody(
      css,
      ".thread-markdown__th[data-col-kind=\"tag\"] .transcript-message__code,\n.thread-markdown__td[data-col-kind=\"tag\"] .transcript-message__code,\n.thread-markdown__th[data-col-kind=\"tag\"] .transcript-message__link,\n.thread-markdown__td[data-col-kind=\"tag\"] .transcript-message__link",
    );
    expect(tagInlineRule).toContain("white-space: nowrap;");
    expect(tagInlineRule).toContain("overflow-wrap: normal;");
    expect(tagInlineRule).toContain("word-break: normal;");
  });

  it("uses tabular numerals, pretty wrapping, KaTeX max-width exemption, and tokenized horizontal scroll fades on markdown tables", () => {
    const tableRule = extractRuleBody(css, ".thread-markdown__table");
    expect(tableRule).toContain("font-variant-numeric: tabular-nums;");

    const cellRule = extractRuleBody(css, ".thread-markdown__th,\n.thread-markdown__td");
    expect(cellRule).toContain("text-wrap: pretty;");

    const katexSelector =
      ".thread-markdown__th[data-cell-math=\"only\"]:has(.katex),\n"
      + ".thread-markdown__td[data-cell-math=\"only\"]:has(.katex),\n"
      + ".thread-markdown__th:has(.katex-display),\n"
      + ".thread-markdown__td:has(.katex-display)";
    const katexRule = extractRuleBody(css, katexSelector);
    expect(katexRule).toContain("max-width: none;");

    // Mixed prose + inline math cells must keep their column max-width so
    // prose still wraps instead of stretching onto one unwrapped line.
    expect(css).not.toContain(".thread-markdown__th:has(.katex)");
    expect(css).not.toContain(".thread-markdown__td:has(.katex)");

    const inlineKatexRule = extractRuleBody(
      css,
      ".thread-markdown__th .katex,\n.thread-markdown__td .katex",
    );
    expect(inlineKatexRule).toContain("white-space: nowrap;");

    const proseIndex = css.indexOf(
      ".thread-markdown__th[data-col-kind=\"prose\"],\n.thread-markdown__td[data-col-kind=\"prose\"]",
    );
    const katexIndex = css.indexOf(katexSelector);
    expect(proseIndex).toBeGreaterThan(-1);
    expect(katexIndex).toBeGreaterThan(proseIndex);

    const wrapRule = extractRuleBody(css, ".thread-markdown__table-wrap");
    expect(wrapRule).toContain("position: relative;");
    expect(wrapRule).toContain("max-width: 100%;");
    expect(wrapRule).toContain("isolation: isolate;");
    expect(wrapRule).not.toMatch(/overflow:\s*hidden;/);

    const fadeSharedRule = extractRuleBody(
      css,
      ".thread-markdown__table-wrap::before,\n.thread-markdown__table-wrap::after",
    );
    expect(fadeSharedRule).toContain("pointer-events: none;");
    expect(fadeSharedRule).toContain("opacity: 0;");

    const fadeLeftRule = extractRuleBody(css, ".thread-markdown__table-wrap::before");
    const fadeRightRule = [
      ...css.matchAll(/(?:^|\n)\.thread-markdown__table-wrap::after\s*\{([^}]*)\}/g),
    ]
      .map((match) => match[1] ?? "")
      .join("\n");
    expect(fadeLeftRule).toContain("var(--bg-app)");
    expect(fadeLeftRule).toContain("var(--border-strong)");
    expect(fadeRightRule).toContain("var(--bg-app)");
    expect(fadeRightRule).toContain("var(--border-strong)");

    const fadeVisibleRule = extractRuleBody(
      css,
      ".thread-markdown__table-wrap[data-scroll-left=\"true\"]::before,\n.thread-markdown__table-wrap[data-scroll-right=\"true\"]::after",
    );
    expect(fadeVisibleRule).toContain("opacity: 1;");

    const scrollFocusRule = extractRuleBody(css, ".thread-markdown__table-scroll:focus-visible");
    expect(scrollFocusRule).toContain("outline: 2px solid var(--focus-ring);");
    expect(scrollFocusRule).toContain("outline-offset: 2px;");

    const innerFocusRule = extractRuleBody(
      css,
      ".thread-markdown__table-scroll :where(:focus-visible)",
    );
    expect(innerFocusRule).toContain("scroll-margin-inline:");

    expect(tableRule).toContain("border-collapse: separate;");
    expect(tableRule).toContain("border-spacing: 0;");

    const stickyWrapRule = extractRuleBody(
      css,
      ".thread-markdown__table-wrap[data-sticky-header=\"true\"]",
    );
    expect(stickyWrapRule).toContain("z-index: 3;");

    const ancestorStickyThRule = extractRuleBody(
      css,
      ".thread-markdown__table-wrap[data-sticky-mode=\"scroll-ancestor\"]\n  .thread-markdown__thead\n  .thread-markdown__th",
    );
    expect(ancestorStickyThRule).toContain("transform: translateY(var(--table-sticky-y, 0px));");

    expect(css).toContain("@keyframes thread-markdown-table-sticky-y");
    expect(css).toContain("@supports (animation-timeline: view())");
    expect(css).toContain("view-timeline-name: --table-sticky-y;");
    expect(css).toContain("animation-timeline: --table-sticky-y;");
    expect(css).toContain("exit-crossing var(--table-sticky-start-offset, 0px)");

    const nativeStickyThRule = extractRuleBody(
      css,
      ".thread-markdown__table-wrap--native-sticky\n  .thread-markdown__thead\n  .thread-markdown__th",
    );
    expect(nativeStickyThRule).toContain("position: sticky;");
    expect(nativeStickyThRule).toContain("top: 0;");

    const pinnedColRule = extractRuleBody(
      css,
      ".thread-markdown__table-wrap[data-pinned-col-active=\"true\"]\n  .thread-markdown__th:first-child,\n.thread-markdown__table-wrap[data-pinned-col-active=\"true\"]\n  .thread-markdown__td:first-child",
    );
    expect(pinnedColRule).toContain("position: sticky;");
    expect(pinnedColRule).toContain("inset-inline-start: 0;");
    expect(pinnedColRule).not.toContain("left: 0;");

    // Internal stacking ladder inside `.thread-markdown__table-wrap` (isolated):
    // active inline code (1) < scroll fades (2) < pinned td (3) < sticky th (4)
    // < pinned th corner (5), and image buttons isolate their own overlays.
    const zIndexOf = (body: string) => Number(body.match(/z-index:\s*(\d+);/)?.[1]);
    const ruleBodiesFor = (selector: string) => {
      const normalized = selector.replace(/\s+/g, " ").trim();
      return appStyleRules
        .filter((rule) =>
          rule.atRules.length === 0
          && rule.selectors.some((item) => item.replace(/\s+/g, " ").trim() === normalized),
        )
        .map((rule) => rule.body)
        .join("\n");
    };
    const activeInlineCopyRule = ruleBodiesFor(".transcript-copy-button--inline:hover");
    const pinnedTdRule = ruleBodiesFor(
      ".thread-markdown__table-wrap[data-pinned-col-active=\"true\"] .thread-markdown__td:first-child",
    );
    const pinnedThRule = ruleBodiesFor(
      ".thread-markdown__table-wrap[data-pinned-col-active=\"true\"] .thread-markdown__th:first-child",
    );
    const activeInlineZ = zIndexOf(activeInlineCopyRule);
    const fadeZ = zIndexOf(fadeSharedRule);
    const pinnedTdZ = zIndexOf(pinnedTdRule);
    const ancestorStickyThZ = zIndexOf(ancestorStickyThRule);
    const nativeStickyThZ = zIndexOf(nativeStickyThRule);
    const pinnedThZ = zIndexOf(pinnedThRule);
    expect(activeInlineZ).toBeGreaterThan(0);
    expect(fadeZ).toBeGreaterThan(activeInlineZ);
    expect(pinnedTdZ).toBeGreaterThan(fadeZ);
    expect(ancestorStickyThZ).toBeGreaterThan(pinnedTdZ);
    expect(nativeStickyThZ).toBeGreaterThan(pinnedTdZ);
    expect(pinnedThZ).toBeGreaterThan(ancestorStickyThZ);
    expect(pinnedThZ).toBeGreaterThan(nativeStickyThZ);

    const imageButtonRule = extractRuleBody(
      css,
      ".transcript-message__image-button,\n.transcript-activity__image-button",
    );
    expect(imageButtonRule).toContain("isolation: isolate;");

    const todosBodyRule = extractRuleBody(css, ".thread-todos-panel__body");
    expect(todosBodyRule).toContain("isolation: isolate;");
    const todosThreadTitleRule = extractRuleBody(css, ".thread-todos-panel__thread-title");
    const todosGroupTitleRule = extractRuleBody(css, ".thread-todos-panel__group-title");
    expect(zIndexOf(todosThreadTitleRule)).toBeGreaterThan(zIndexOf(stickyWrapRule));
    expect(zIndexOf(todosGroupTitleRule)).toBeGreaterThan(zIndexOf(todosThreadTitleRule));

    const commandPaneRule = extractRuleBody(
      css,
      ".transcript-command__block,\n.transcript-command__output",
    );
    expect(commandPaneRule).toContain("isolation: isolate;");
    const commandFadeRule = extractRuleBody(
      css,
      ".transcript-command__block::before,\n.transcript-command__block::after,\n.transcript-command__output::before,\n.transcript-command__output::after",
    );
    expect(zIndexOf(commandFadeRule)).toBeGreaterThan(activeInlineZ);

    const cellLogicalRule = extractRuleBody(css, ".thread-markdown__th,\n.thread-markdown__td");
    expect(cellLogicalRule).toContain("text-align: start;");
    expect(cellLogicalRule).not.toContain("text-align: left;");

    // The toolbar is a row above the table at its inline end, never a layer
    // over the header row.
    const tableActionsRule = extractRuleBody(css, ".thread-markdown__table-actions");
    expect(tableActionsRule).toContain("justify-content: flex-end;");
    expect(tableActionsRule).not.toContain("position: absolute;");
    expect(tableActionsRule).not.toContain("right:");

    // After other prose, the toolbar floats above the table's top edge
    // instead of reserving a row, so the gap before a table matches the gap
    // between paragraphs. It must stay outside the table (bottom: 100%),
    // opaque, and inert while hidden so it never blocks the prose under it.
    // A table that opens its container keeps the in-flow row, and so does a
    // table after only a quote's Copy button (the quote's scroll box clips a
    // floated toolbar) or after a rule (too short to float over). Dropping an
    // exclusion changes this selector, so the lookup below fails.
    const overlayFrameSelector = ":is(.thread-markdown, .thread-markdown :is(li, blockquote)) > .thread-markdown__table-frame:not(:first-child, .transcript-copy-button--section:first-child + *, .transcript-message__rule + *)";
    const overlayRuleBody = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect(start).toBeGreaterThan(-1);
      expect(css.slice(css.lastIndexOf("@media", start), start)).toMatch(/^@media \(hover: hover\) \{/);
      return css.slice(start, css.indexOf("\n  }", start));
    };
    // The frame anchors bottom: 100%; without it the toolbar lands on a
    // distant positioned ancestor.
    expect(overlayRuleBody(overlayFrameSelector)).toContain("position: relative;");
    const overlayRule = overlayRuleBody(`${overlayFrameSelector} > .thread-markdown__table-actions`);
    expect(overlayRule).toContain("position: absolute;");
    expect(overlayRule).toContain("bottom: 100%;");
    expect(overlayRule).toContain("inset-inline-end: 0;");
    expect(overlayRule).toContain("background: var(--bg-panel-elevated);");
    expect(overlayRule).toContain("pointer-events: none;");
    expect(overlayRule).not.toMatch(/\n\s*top:/);
    // Under the pinned transcript headers (z-index 4 and up).
    expect(overlayRule).toContain("z-index: 3;");

    const pinActionVisibleRule = extractRuleBody(
      css,
      ".thread-markdown__table-frame:has(> .thread-markdown__table-wrap[data-can-pin-col=\"true\"])\n  .thread-markdown__table-action--pin",
    );
    expect(pinActionVisibleRule).toContain("display: inline-flex;");

    const emptyActionBarRule = extractRuleBody(
      css,
      ".thread-markdown__table-frame:not(:has(> .thread-markdown__table-wrap[data-can-pin-col=\"true\"]))\n  > .thread-markdown__table-actions:not(:has(.thread-markdown__table-action--expand, .thread-markdown__table-action--copy))",
    );
    expect(emptyActionBarRule).toContain("display: none;");

    const tableViewerRule = extractRuleBody(css, ".table-viewer-modal__content");
    expect(tableViewerRule).toContain("width:");
    expect(tableViewerRule).toContain("height:");

    // The viewer's table scrolls inside the dialog only while every box from
    // the markdown column down to the scroll box is a shrinkable flex item.
    // The frame sits between the column and the wrap, so it must fill too;
    // otherwise it grows to the table's height and the body clips the rows.
    const viewerFillRule = extractRuleBody(
      css,
      ".table-viewer-modal__markdown > .thread-markdown__table-frame,\n.table-viewer-modal__markdown .thread-markdown__table-wrap--native-sticky",
    );
    expect(viewerFillRule).toContain("display: flex;");
    expect(viewerFillRule).toContain("flex: 1 1 auto;");
    expect(viewerFillRule).toContain("flex-direction: column;");
    expect(viewerFillRule).toContain("min-height: 0;");
  });

  it("bounds long transcript code and quote blocks with their own vertical scroll", () => {
    const preRule = extractRuleBody(css, ".transcript-message__pre");
    expect(preRule).toContain("max-height:");
    expect(preRule).toContain("overflow-y: auto;");
    expect(preRule).toContain("scrollbar-gutter: stable;");

    const quoteRule = extractRuleBody(css, ".transcript-message__blockquote");
    expect(quoteRule).toContain("max-height:");
    expect(quoteRule).toContain("overflow-y: auto;");
    expect(quoteRule).toContain("overflow-x: hidden;");
    expect(quoteRule).toContain("scrollbar-gutter: stable;");
    expect(quoteRule).toContain("border-inline-start: 2px solid var(--border-strong);");
    expect(quoteRule).toContain("padding-inline: 14px 38px;");
    expect(quoteRule).toContain("border-start-start-radius: 0;");
    expect(quoteRule).toContain("border-start-end-radius: 6px;");
    expect(quoteRule).not.toContain("border-left:");

    const quoteCopyRule = extractRuleBody(
      css,
      ".transcript-message__blockquote .transcript-copy-button--section",
    );
    expect(quoteCopyRule).toContain("inset-inline-end: 0;");
    expect(quoteCopyRule).not.toContain("right:");

    const composerQuoteRule = extractRuleBody(
      css,
      ".composer-tiptap-input__editor blockquote",
    );
    expect(composerQuoteRule).toContain("border-inline-start: 2px solid var(--border-strong);");
    expect(composerQuoteRule).toContain("padding-inline-start: 10px;");

    const composerListRule = extractRuleBody(
      css,
      ".composer-tiptap-input__editor ul,\n.composer-tiptap-input__editor ol",
    );
    expect(composerListRule).toContain("padding-inline-start: 20px;");

    const composerCodeRule = extractRuleBody(
      css,
      ".composer-tiptap-input__editor :not(pre) > code",
    );
    expect(composerCodeRule).toContain("direction: ltr;");
    expect(composerCodeRule).toContain("unicode-bidi: isolate;");

    const composerPreRule = extractRuleBody(
      css,
      ".composer-tiptap-input__editor pre",
    );
    expect(composerPreRule).toContain("direction: ltr;");
    expect(composerPreRule).toContain("unicode-bidi: isolate;");

    const focusRule = extractRuleBody(
      css,
      ".transcript-message__blockquote:focus-visible,\n.transcript-message__pre:focus-visible"
    );
    expect(focusRule).toContain("outline: 2px solid var(--focus-ring);");
    expect(focusRule).toContain("outline-offset: 2px;");

    expect(css).not.toContain("transcript-message__collapse-toggle");
  });

  it("styles the sidebar scroll lanes with scrollbar-width only (no ::-webkit-scrollbar fat-flicker)", () => {
    // Regression guard. A `::-webkit-scrollbar` block on these lanes
    // makes Chromium render a fat *custom* scrollbar whenever it drops
    // into classic-scrollbar mode (a mouse is attached, "Show scroll
    // bars: Always" is set, or transiently while another app grabs the
    // screen) — the webkit width overrides `scrollbar-width: thin`, so
    // the bar visibly jumps fat and snaps back. The lanes must style the
    // scrollbar ONLY via the standard properties so it stays thin in
    // both overlay and classic modes.
    // Each lane appears in more than one rule (a shared base rule plus
    // its dedicated scroll rule), so collect every rule body for the
    // selector and assert the scroll rule among them opts into thin.
    for (const selector of [".sidebar-list--dense", ".directory-groups"]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const bodies = [
        ...css.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "g")),
      ].map((match) => match[1]);
      expect(bodies.some((body) => body.includes("scrollbar-width: thin;"))).toBe(
        true
      );
    }
    expect(css).not.toMatch(
      /\.(?:sidebar-list--dense|directory-groups)::-webkit-scrollbar/
    );
  });

  it("keeps the directory pin boundary neutral in both densities", () => {
    // Both densities share one 2px list gap since the 2026-08 inter-card
    // spacing pass. The zero-height boundary sits between two gaps where
    // without it there would be one, so it cancels exactly one: the boundary
    // stays layout-neutral as long as the two values match. Cancelling both
    // put the row after it flush against the row before it.
    expect(
      extractRuleBody(css, ".sidebar-list,\n.directory-groups"),
    ).toContain("gap: 2px;");
    expect(
      extractRuleBody(css, ".directory-row__pin-drop-boundary"),
    ).toContain("margin-block: -2px 0;");
  });

  it("aligns the sidebar masthead and lanes to one shared inset system", () => {
    // Regression guard. The thread/directory lanes bleed to the rail walls
    // and re-inset to `--sidebar-lane-inset`, while the masthead chrome
    // (pills + lens switch) pulls out from the wider `--sidebar-rail-inset`
    // to the same lane edge via the derived `--sidebar-masthead-pull`. The
    // tabs/pills once sat at the rail inset while the cards sat narrower, so
    // they read as misaligned; the Directories lane separately drifted to a
    // 4px left gutter while the Recents lane was at 8px. Both classes of
    // drift were silent because no test pinned the relationship — so pin it
    // here by asserting every consumer reads the shared tokens, not a
    // hand-tuned literal.
    const sidebarBody = extractRuleBody(css, ".sidebar");
    expect(sidebarBody).toMatch(/--sidebar-rail-inset:\s*16px;/);
    expect(sidebarBody).toMatch(/--sidebar-lane-inset:\s*8px;/);
    // The masthead pull is always derived from the two insets, never set
    // by hand — that's what keeps the chrome glued to the lane edge.
    expect(sidebarBody).toMatch(
      /--sidebar-masthead-pull:\s*calc\(\s*var\(--sidebar-lane-inset\)\s*-\s*var\(--sidebar-rail-inset\)\s*\)/
    );

    // Both lanes inset to the same lane token (no recurrence of the
    // 4px-left / 8px-left split between Directories and Recents). Each
    // selector has more than one base rule (a layout rule plus the scroll
    // rule), so collect every body and assert the inset lives in one of
    // them — mirroring the scrollbar guard above.
    for (const selector of [".sidebar-list--dense", ".directory-groups"]) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const bodies = [
        ...css.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "g")),
      ].map((match) => match[1]);
      expect(
        bodies.some((body) =>
          /padding-inline:\s*var\(--sidebar-lane-inset\);/.test(body)
        )
      ).toBe(true);
    }

    // Both masthead rows pull out to the lane edge via the shared token.
    for (const selector of [".runtime-identity", ".lens-switch"]) {
      expect(extractRuleBody(css, selector)).toMatch(
        /margin-inline:\s*var\(--sidebar-masthead-pull\)/
      );
    }
    // The lens switch is an inline-grid that can't stretch, so it also
    // grows its explicit width by twice the pull to reach both lane edges.
    expect(extractRuleBody(css, ".lens-switch")).toMatch(
      /width:\s*calc\(\s*100%\s*-\s*2\s*\*\s*var\(--sidebar-masthead-pull\)\s*\)/
    );

    // The scroll region cancels exactly the rail padding to bleed to the
    // walls — kept in lockstep with the padding via the same token.
    expect(extractRuleBody(css, ".sidebar__scroll-region")).toMatch(
      /margin-inline:\s*calc\(\s*-1\s*\*\s*var\(--sidebar-rail-inset\)\s*\)/
    );
  });

  it("keeps the Settings nav on the sidebar's lane and brand alignment", () => {
    // The Settings nav is the inset system's second consumer, and neither
    // half of its participation can be read off a single declaration.
    // Its rows run in the lane as a LITERAL — `--sidebar-lane-inset` is
    // scoped to `.sidebar` and does not inherit into this subtree — and its
    // brand x is a SUM, because the masthead adds back the rail difference
    // the narrower lane gave up. Assert both, or a later edit to either
    // number alone drifts the Settings list off the thread list's density
    // (the bug this nav was retuned to fix) or its wordmark off the main
    // one, with every existing literal assertion still green.
    const sidebar = extractRuleBody(css, ".sidebar");
    const lane = Number(sidebar.match(/--sidebar-lane-inset:\s*(\d+)px;/)?.[1]);
    const rail = Number(sidebar.match(/--sidebar-rail-inset:\s*(\d+)px;/)?.[1]);
    const navLane = settingsNavInset(css);
    expect(navLane).toBe(lane);

    // Brand x, macOS: both mastheads reserve the stoplight gutter from
    // inside their own inset, and the two totals must be the same number.
    const brandX = (inset: number, masthead: string, pattern: RegExp) =>
      inset + Number(masthead.match(pattern)?.[1]);
    const sidebarBrandX = brandX(
      rail,
      extractRuleBody(css, ".sidebar__masthead"),
      /padding:\s*10px 0 0 (\d+)px;/,
    );
    expect(
      brandX(
        navLane,
        extractRuleBody(css, ".settings-nav__masthead"),
        /padding:\s*10px 0 0 (\d+)px;/,
      ),
    ).toBe(sidebarBrandX);

    // …and on the two branches that release that reservation, where the
    // main sidebar's masthead drops to 0 and lands the brand on the rail.
    for (const override of [
      /:root\[data-platform\]:not\(\[data-platform="darwin"\]\):not\(\[data-platform="win32"\]\)\s*\.settings-nav__masthead\s*\{[^}]*?padding-left:\s*(\d+)px;/,
      /:root\[data-platform="darwin"\]\[data-fullscreen="true"\]\s*\.settings-nav__masthead\s*\{[^}]*?padding-left:\s*(\d+)px;/,
    ]) {
      expect(navLane + Number(css.match(override)?.[1])).toBe(rail);
    }
  });

  it("scrolls the Settings nav's section list without letting the reserved gutter move the rows", () => {
    // Regression guard. `.settings-nav` clips without becoming a scroll
    // container (`overflow: clip` + explicit `min-width: 0; min-height: 0;`
    // keeps the bleed below inside the column while preventing `scrollIntoView`
    // from shifting the nav sideways under wide fallback/custom fonts), so the
    // section list needs a scroll container of its own or its tail is simply
    // unreachable at the 640px minimum window height. The nav must KEEP
    // clipping — the fix is the inner lane, not `overflow: auto` on the nav,
    // which would scroll the brand out from under the stoplights.
    const nav = extractRuleBody(css, ".settings-nav");
    expect(nav).toContain("overflow: clip;");
    expect(nav).not.toContain("overflow: hidden;");
    expect(nav).toContain("min-width: 0;");
    expect(nav).toContain("min-height: 0;");

    for (const selector of [".settings-screen", ".settings-main"]) {
      const frame = extractRuleBody(css, selector);
      expect(frame).toContain("overflow: clip;");
      expect(frame).not.toContain("overflow: hidden;");
    }

    const lane = extractRuleBody(css, ".settings-nav__sections");
    expect(lane).toContain("overflow-y: auto;");
    // `flex: 1` + `min-height: 0` is what lets the lane fill the nav column
    // and then shrink below its content. Drop the `flex` and the lane sizes
    // to its content instead: it still scrolls (flex-shrink covers that), but
    // it stops spanning the column, so the scrollbar track no longer reaches
    // the nav's full height. Measured: 523px tall becomes 499px.
    expect(lane).toContain("flex: 1;");
    expect(lane).toContain("min-height: 0;");

    // Same bleed-then-re-inset move as `.sidebar-list--dense`, and it must
    // land back on the nav's OWN inset — Exit sits outside the scroller,
    // so a lane that re-insets to anything else moves every row sideways
    // relative to the chrome above it. Derive both from
    // the nav's padding rather than repeating the number: this rule was
    // written against the pre-#1901 16px nav and went stale the same week
    // that padding moved to the 8px lane.
    const navInset = settingsNavInset(css);
    expect(navInset).toBeGreaterThan(0);
    expect(lane).toMatch(new RegExp(`margin-inline:\\s*-${navInset}px;`));
    expect(lane).toMatch(new RegExp(`padding-inline:\\s*${navInset}px;`));

    // The rows lost the nav's own `gap` when they moved into the lane, so
    // the lane has to restate it or the list re-spaces itself. Guarded like
    // `navInset` above, so a nav gap this regex stops matching reports the
    // nav rather than blaming the lane for not containing "gap: undefined;".
    const navGap = nav.match(/\n\s*gap:\s*(\d+px);/)?.[1];
    expect(navGap).toBeDefined();
    expect(lane).toContain(`gap: ${navGap};`);
    // The rows sit one level deeper again, inside a category group, which
    // restates the same gap so grouping moves no row against its neighbour.
    expect(extractRuleBody(css, ".settings-nav__category")).toContain(
      `gap: ${navGap};`,
    );

    // Without a reserved gutter every row would jump sideways the moment a
    // classic scrollbar appeared (Windows and Linux always; macOS under
    // "Show scroll bars: Always"), because the bar takes layout width.
    expect(lane).toContain("scrollbar-gutter: stable;");

    // Defining a `::-webkit-scrollbar` block here would override the
    // universal `scrollbar-width: thin` and reintroduce the classic-mode
    // fat-bar flicker — the same trap the sidebar lanes are guarded from.
    expect(css).not.toMatch(/\.settings-nav__sections::-webkit-scrollbar/);
  });

  it("applies a thin, themed scrollbar to every scroller via the universal selector (scrollbar-width does not inherit)", () => {
    // `scrollbar-color` inherits but `scrollbar-width` does NOT, so a
    // `:root` rule alone leaves scrollers at the chunky default width in
    // classic mode (only tinted). The universal selector sets the thin
    // width on every element so all scroll containers (transcript,
    // settings, …) actually render thin.
    const universal = extractRuleBody(css, "*");
    expect(universal).toContain("scrollbar-width: thin;");
    expect(universal).toContain(
      "scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);"
    );
  });

  it("keeps the PR chip and its hover card on one set of dot-color rules", () => {
    // The card's dot must never disagree with the chip that opened it, so the
    // two share declarations rather than each naming tokens. Restating a color
    // in a card-only rule is how they drift; this fails if anyone does.
    for (const [chipSelector, cardSelector] of [
      [".pr-chip--passing .pr-chip__dot", ".pr-status-card .pr-status-card__dot--passing"],
      [".pr-chip--failing .pr-chip__dot", ".pr-status-card .pr-status-card__dot--failing"],
      [".pr-chip--pending .pr-chip__dot", ".pr-status-card .pr-status-card__dot--pending"],
      [".pr-chip--merged .pr-chip__dot", ".pr-status-card .pr-status-card__dot--merged"],
      [".pr-chip--closed .pr-chip__dot", ".pr-status-card .pr-status-card__dot--closed"],
      [
        ".pr-chip.pr-chip--conflicting .pr-chip__dot",
        ".pr-status-card .pr-status-card__dot--conflicting",
      ],
    ]) {
      const escaped = chipSelector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(css).toMatch(
        new RegExp(`${escaped},\\s*\\n${cardSelector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`)
      );
    }

    // The card's dot modifiers carry an extra `.pr-status-card` qualifier so
    // they outrank `.pr-status-card__dot`'s default gray, which is declared
    // later in the file. Drop the qualifier and every dot goes gray.
    expect(css).not.toMatch(/\n\.pr-status-card__dot--\w+\s*[,{]/);
  });

  it("layers the PR hover card above the Star Map window root", () => {
    // PR chips render on cards inside `.star-map-window`, whose stacking
    // context scopes the card z-scale — the portal only has to beat the
    // window root's own z-index, not the cards inside it.
    const windowRule = extractRuleBody(css, ".star-map-window");
    const card = extractRuleBody(css, ".pr-status-card");
    const windowZ = Number(windowRule.match(/z-index:\s*(\d+);/)?.[1]);
    const cardZ = Number(card.match(/z-index:\s*(\d+);/)?.[1]);
    expect(Number.isFinite(windowZ)).toBe(true);
    expect(cardZ).toBeGreaterThan(windowZ);
  });

  it("keeps thinking scanner variants on one shared visible sweep", () => {
    expect(css).not.toContain("--thinking-scanner-progress");
    expect(css).not.toContain("--thinking-scanner-full-offset");
    expect(css).not.toContain("--thinking-scanner-mini-offset");
    expect(css).toContain("@keyframes pwragent-thinking-scanner-sweep");
    // Read the blocks out by selector rather than matching declarations
    // anywhere after the first `.thinking-scanner {` in the file. A descendant
    // rule that retints the scanner (`.signal-count--remote-active
    // .thinking-scanner`) ends with the same three characters, so an
    // unanchored pattern starts THERE and lazily bridges thousands of lines to
    // collect these declarations from wherever they happen to live — which
    // would let the geometry drift out of the base block with the test still
    // green. `extractRuleBody` anchors on a line start and stops at the
    // block's own closing brace.
    const scanner = extractRuleBody(css, ".thinking-scanner");
    expect(scanner).toMatch(/--thinking-scanner-beam-width:\s*18px;/);
    expect(scanner).toMatch(/--thinking-scanner-travel:\s*44px;/);
    expect(scanner).toMatch(/width:\s*62px;/);
    const miniScanner = extractRuleBody(css, ".thinking-scanner--mini");
    expect(miniScanner).toMatch(/--thinking-scanner-beam-width:\s*6px;/);
    expect(miniScanner).toMatch(/--thinking-scanner-travel:\s*10px;/);
    expect(miniScanner).toMatch(/width:\s*16px;/);
    expect(extractRuleBody(css, ".thinking-scanner__beam")).toMatch(
      /animation:\s*pwragent-thinking-scanner-sweep 1800ms steps\(27, end\) infinite;/
    );
  });

  it("keeps every composer autocomplete on the shared popover highlight", () => {
    // The `$` / `/` / `@` / `#` pickers are four render branches of one
    // control, and they drifted into two different selection languages:
    // `@` tinted with --accent-soft (matching `.reference-picker__row`,
    // `.project-picker__row`, and `.branch-picker__option`) while the
    // other three drew the thread-row treatment — an --accent-border
    // outline, a --bg-row-active fill, AND a 3px --accent ::before bar
    // (the thread-row marker then; it is an inset edge now).
    // That put three separate tangerines on one row and made the same
    // gesture look like two different things.
    //
    // The tint is the popover language; the edge + border + row-active
    // fill stays reserved for `.thread-row.is-selected`, which marks a
    // persistent selection rather than a transient "Enter lands here".
    //
    // The tint belongs to the keyboard cursor alone. The pointer does not
    // move that cursor, and hover used to share the rule, so a pointer on
    // `/agents` and the cursor on `/review` drew two identical rows. The
    // cursor also takes the inset ring an `aria-activedescendant` row takes.
    const cursor = css.match(
      /\n\.composer__autocomplete-option\.is-active\s*\{(?<body>[^}]*)\}/
    )?.groups?.body;
    expect(cursor).toBeTruthy();
    expect(cursor).toContain("background: var(--accent-soft);");
    expect(cursor).toContain("color: var(--accent-bright);");
    expect(cursor).toContain("outline: 2px solid var(--focus-ring);");
    expect(cursor).toContain("outline-offset: -2px;");
    // No per-picker override may reintroduce a second highlight: not an
    // accent bar or edge, and not the thread-row fill/outline pair.
    expect(css).not.toMatch(
      /\.composer__autocomplete-option(?:[^{]*)\.is-active(?:[^{]*)::before\s*\{/
    );
    expect(cursor).not.toContain("box-shadow");
    expect(cursor).not.toContain("var(--bg-row-active)");
    expect(cursor).not.toContain("var(--accent-border)");

    const hover = extractRuleBody(
      css,
      ".composer__autocomplete-option:hover:not(:disabled):not(.is-active)",
    );
    expect(hover).toContain("background: var(--surface-overlay-hover);");
    expect(hover).not.toMatch(/var\(--accent/);
  });

  it("does not let a disabled autocomplete row hover into a highlight", () => {
    // `.composer__autocomplete-option:disabled` sits ~1200 lines earlier
    // with identical specificity, so it loses on source order. Without
    // the guard, hovering a disabled row (the remote-federation "Add
    // directory… / Add file…" actions) paints it and overrides its muted
    // disabled color — the row looks live. The sibling pickers guard the
    // same way.
    expect(css).toContain(
      ".composer__autocomplete-option:hover:not(:disabled):not(.is-active) {",
    );
    expect(css).not.toMatch(
      /^\.composer__autocomplete-option:hover\s*[,{]/m
    );
  });

  it("keeps the autocomplete typed-run highlight legible on the tinted row", () => {
    // On the hovered/active row the whole label is already
    // --accent-bright, so a color-only match highlight disappears on
    // precisely the row the operator is reading. Weight carries it in
    // both states; color alone is not enough.
    const matchRule = extractRuleBody(css, ".composer__autocomplete-match");
    expect(matchRule).toContain("color: var(--accent-bright);");
    expect(matchRule).toMatch(/font-weight:\s*700;/);
  });

  it("spends no accent on autocomplete row badges or kind icons", () => {
    // Per UI-THEME.md's accent-ramp rule: a row carries the selection
    // tint and the typed run, and nothing else. Badges are metadata and
    // rank via neutrals; kind icons stay muted through hover so the row
    // reads as one signal instead of lighting up every glyph.
    const pwragentBadge = extractRuleBody(
      css,
      ".composer__autocomplete-source--pwragent",
    );
    expect(pwragentBadge).not.toMatch(/var\(--accent/);
    expect(pwragentBadge).toContain("border-color: var(--border-strong);");

    const kindIcon = extractRuleBody(css, ".composer__autocomplete-title > svg");
    expect(kindIcon).toContain("color: var(--text-muted);");

    // The `/` picker used to draw an --accent-border box containing a
    // literal "/" immediately before a label that already read
    // "/review". It duplicated the sigil and spent a third tangerine to
    // do it.
    expect(css).not.toContain(".composer__autocomplete-token");
  });
});

describe("color theme contract", () => {
  const DARK_THEMES = [
    "catppuccin-mocha",
    "solarized-dark",
    "gray-dark",
    "blue-dark",
    "phosphor-dark",
  ];
  const LIGHT_THEMES = ["catppuccin-latte", "solarized-light", "gray-light", "blue-light"];
  // The floors the COLOR THEMES comment in app.css states: text at WCAG AA
  // plus 0.05 of margin for rendering, and non-text marks at 3:1 plus the
  // same margin. Tangerine is not held to them; its blocks carry their own
  // contrast notes, including a list of known light-theme debt.
  const TEXT_FLOOR = 4.55;
  const MARK_FLOOR = 3.05;
  const blockFor = (theme: string): Record<string, string> =>
    extractTokensForSelector(css, `:root[data-color-theme="${theme}"]`);
  // The cascade each theme actually renders with: the scheme block it
  // overrides, then its own block.
  const themes = Object.fromEntries([
    ...DARK_THEMES.map((theme) => [
      theme,
      { ...extractRootTokens(css), ...blockFor(theme) },
    ]),
    ...LIGHT_THEMES.map((theme) => [
      theme,
      {
        ...extractRootTokens(css),
        ...extractTokensForSelector(css, ':root[data-theme="light"]'),
        ...blockFor(theme),
      },
    ]),
  ]) as Record<string, Record<string, string>>;

  const hexToRgb = (hex: string): number[] =>
    [0, 2, 4].map((start) => Number.parseInt(expandHex(hex).slice(start, start + 2), 16));
  const rgbToHex = (rgb: number[]): string =>
    `#${rgb.map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;
  const composite = (foreground: string, background: string, alpha: number): string => {
    const front = hexToRgb(foreground);
    const back = hexToRgb(background);
    return rgbToHex(front.map((channel, index) => channel * alpha + back[index] * (1 - alpha)));
  };

  /** Resolve a token to the opaque color it paints on `background`:
   *  `var()` aliases follow the cascade, and a `color-mix(… X%,
   *  transparent)` overlay is composited onto the background. */
  const paint = (
    theme: Record<string, string>,
    value: string,
    background: string,
  ): string => {
    const alias = value.match(/^var\(--([a-z0-9-]+)\)$/)?.[1];
    if (alias) return paint(theme, theme[alias], background);
    const overlay = value.match(
      /^color-mix\(in srgb, (?<base>var\(--[a-z0-9-]+\)|#[0-9a-f]{6}) (?<pct>[\d.]+)%, (?<target>transparent|var\(--[a-z0-9-]+\)|#[0-9a-f]{6})\)$/,
    )?.groups;
    if (overlay) {
      const targetColor = overlay.target === "transparent"
        ? background
        : paint(theme, overlay.target, background);
      return composite(
        paint(theme, overlay.base, targetColor),
        targetColor,
        Number(overlay.pct) / 100,
      );
    }
    expect(value, "an opaque hex color").toMatch(/^#[0-9a-f]{6}$/);
    return value;
  };

  /** Every background a text token can land on: the flat surfaces, plus
   *  the 12% and 16% accent tints over the surfaces that carry them. */
  const textBackgrounds = (theme: Record<string, string>): string[] => {
    const flat = [
      "bg-app",
      "bg-sidebar",
      "bg-panel",
      "bg-panel-elevated",
      "bg-panel-hover",
      "bg-row-active",
      "bg-input",
    ].map((name) => paint(theme, theme[name], "#000000"));
    const tinted = ["bg-panel", "bg-sidebar", "bg-panel-hover"].flatMap((name) => {
      const surface = paint(theme, theme[name], "#000000");
      return [12, 16].map((pct) =>
        composite(paint(theme, theme.accent, surface), surface, pct / 100));
    });
    return [...flat, ...tinted];
  };

  const worstCase = (
    theme: Record<string, string>,
    token: string,
    backgrounds: string[],
  ): number => Math.min(
    ...backgrounds.map((background) =>
      contrastRatio(paint(theme, theme[token], background), background)),
  );

  it("gives every theme in the shared enums a token block, and no others", () => {
    // The ids in app.css are the ids the settings write; a typo on either
    // side would render Tangerine with no error anywhere.
    const blocks = [...css.matchAll(/\n:root\[data-color-theme="([a-z0-9-]+)"\] \{/g)]
      .map((match) => match[1])
      .sort();
    expect(blocks).toEqual([...DARK_THEMES, ...LIGHT_THEMES].sort());
  });

  it("sets the full themeable token set in every block", () => {
    // A token a block leaves out falls through to Tangerine, so a theme
    // that forgets one paints a stray Tangerine color. Catppuccin Mocha is
    // the reference set; ANSI colors are optional (Tangerine's are kept).
    const required = Object.keys(blockFor("catppuccin-mocha"))
      .filter((token) => !token.startsWith("terminal-ansi-"))
      .sort();
    for (const theme of [...DARK_THEMES, ...LIGHT_THEMES]) {
      const tokens = Object.keys(blockFor(theme));
      expect(required.filter((token) => !tokens.includes(token)), theme).toEqual([]);
    }
  });

  it("matches each block's color-scheme to the scheme it renders in", () => {
    for (const theme of DARK_THEMES) {
      expect(extractRuleBody(css, `:root[data-color-theme="${theme}"]`), theme)
        .toContain("color-scheme: dark;");
    }
    for (const theme of LIGHT_THEMES) {
      expect(extractRuleBody(css, `:root[data-color-theme="${theme}"]`), theme)
        .toContain("color-scheme: light;");
    }
  });

  it("leaves the theme-neutral tokens to the scheme blocks", () => {
    for (const theme of [...DARK_THEMES, ...LIGHT_THEMES]) {
      for (const neutral of [
        "shadow-base",
        "shadow-popover",
        "star-map-float-border",
        "star-map-float-shadow",
        "chat-column-max",
      ]) {
        expect(blockFor(theme), `${theme}: ${neutral}`).not.toHaveProperty(neutral);
      }
    }
  });

  it("keeps every text token at its stated floor on the lowest-contrast surface it can land on", () => {
    for (const [name, theme] of Object.entries(themes)) {
      const backgrounds = textBackgrounds(theme);
      for (const token of [
        "text-primary",
        "text-secondary",
        "text-muted",
        "text-subtle",
        "accent",
        "accent-strong",
        "accent-bright",
        "status-ok",
        "status-warning-text",
        "status-error",
        "info-teal",
        "brand-purple",
        "danger-text-light",
        "savings-great",
        "savings-good",
        "savings-even",
        "savings-over",
      ]) {
        expect(worstCase(theme, token, backgrounds), `${name}: ${token}`)
          .toBeGreaterThanOrEqual(TEXT_FLOOR);
      }
      for (const [text, soft] of [
        ["danger-text", "danger-soft"],
        ["success-text", "success-soft"],
        ["info-text", "info-soft"],
      ]) {
        const tinted = backgrounds.map((background) => paint(theme, theme[soft], background));
        expect(worstCase(theme, text, [...backgrounds, ...tinted]), `${name}: ${text}`)
          .toBeGreaterThanOrEqual(TEXT_FLOOR);
      }
      for (const fill of ["accent-fill", "accent-fill-strong"]) {
        for (const ink of ["button-text", "accent-on"]) {
          expect(
            contrastRatio(theme[ink], paint(theme, theme[fill], "#000000")),
            `${name}: ${ink} on ${fill}`,
          ).toBeGreaterThanOrEqual(TEXT_FLOOR);
        }
      }
      expect(
        contrastRatio(
          paint(theme, theme["terminal-fg"], theme["terminal-bg"]),
          theme["terminal-bg"],
        ),
        `${name}: terminal-fg`,
      ).toBeGreaterThanOrEqual(TEXT_FLOOR);
    }
  });

  it("keeps compact skill descriptions readable on the selected row in every theme", () => {
    const ink = collectAppCssRules()
      .filter((rule) => rule.selector.includes(".compact-composer__mention-meta"))
      .flatMap((rule) => [...rule.body.matchAll(/(?:^|[;\s])color:\s*var\(--([a-z0-9-]+)\)/g)].map((match) => match[1]))
      .at(-1)!;
    for (const [name, theme] of Object.entries({
      tangerine: extractRootTokens(css),
      "tangerine-light": { ...extractRootTokens(css), ...extractTokensForSelector(css, ':root[data-theme="light"]') },
      ...themes,
    })) {
      const panel = paint(theme, theme["bg-panel-elevated"], "#000000");
      const selected = paint(theme, theme["accent-soft"], panel);
      expect(contrastRatio(paint(theme, theme[ink], selected), selected), `${name}: selected compact description`)
        .toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps muted metadata readable on the hover wash in every theme", () => {
    // A hovered row keeps its muted metadata (compact skill descriptions,
    // branch and commit times, agent picker meta), so the wash is held to
    // the muted ink's floor rather than each row lifting its own. At 7% it
    // fell to 4.47:1 in Tangerine dark, and at 6% to 4.46:1 over Tangerine
    // light's panel.
    for (const [name, theme] of Object.entries({
      tangerine: extractRootTokens(css),
      "tangerine-light": { ...extractRootTokens(css), ...extractTokensForSelector(css, ':root[data-theme="light"]') },
      ...themes,
    })) {
      for (const surface of ["bg-panel-elevated", "bg-panel"]) {
        const base = paint(theme, theme[surface], "#000000");
        const hovered = paint(theme, theme["surface-overlay-hover"], base);
        expect(
          contrastRatio(paint(theme, theme["text-muted"], hovered), hovered),
          `${name}: --text-muted on the hover wash over --${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps the composer autocomplete popup's text at its floor in every theme", () => {
    // The `$` and `@` popups are a raised panel. The keyboard-active row lays
    // the 12% accent tint over it, and a hovered row the neutral wash. The sweep above tints the
    // panel, sidebar, and hover surfaces, not the raised panel, and the E2E
    // gate scans the open popup's contrast in Tangerine only. Every color
    // the popup paints comes from a token, so the theme blocks are measured
    // here. The tokens are read from the popup's own rules.
    expect(extractRuleBody(css, ".composer__autocomplete")).toContain(
      "background: var(--bg-panel-elevated);",
    );
    const activeRow = extractRuleBody(css, ".composer__autocomplete-option.is-active");
    expect(activeRow).toContain("background: var(--accent-soft);");
    expect(activeRow).toContain("color: var(--accent-bright);");
    expect(extractRuleBody(
      css,
      ".composer__autocomplete-option:hover:not(:disabled):not(.is-active)",
    )).toContain("background: var(--surface-overlay-hover);");

    // Each ink is measured on every surface it can reach. Everything meets
    // the panel. Everything also meets the active row, except two cases:
    // the section divider and remote-loading line sit between rows, and an
    // element that the hovered AND the keyboard-active row both repaint
    // shows its base ink only on the panel.
    const HIGHLIGHT = /\.composer__autocomplete-option(:hover:not\(:disabled\)|\.is-active) /;
    const BETWEEN_ROWS = /\.composer__autocomplete-(?:section-divider|remote-loading)$/;
    const popupSelectors = collectAppCssRules()
      .filter((rule) => /\.(?:composer__autocomplete|skill-origin-chip)\b/.test(rule.selector))
      .flatMap((rule) => rule.selector.split(/,\s*/).map((selector) => ({ selector, rule })));
    const repaintedBy = new Map<string, Set<string>>();
    for (const { selector } of popupSelectors) {
      const state = selector.match(HIGHLIGHT);
      if (!state) continue;
      const base = selector.replace(state[0], "");
      repaintedBy.set(base, (repaintedBy.get(base) ?? new Set()).add(state[1]));
    }
    // The `@` picker's path, and Move to Project's, which reuses its classes.
    expect([
      ...repaintedBy.get(".composer__autocomplete--directories .composer__autocomplete-meta") ?? [],
    ].sort()).toEqual([".is-active", ":hover:not(:disabled)"]);

    const inks = {
      text: { panel: new Set<string>(), "active row": new Set<string>() },
      mark: { panel: new Set<string>(), "active row": new Set<string>() },
    };
    for (const { selector, rule } of popupSelectors) {
      for (const [, token] of rule.body.matchAll(/(?:^|[;\s])color:\s*var\(--([a-z0-9-]+)\)/g)) {
        // An icon is a non-text mark; everything else in a row is text.
        const kind = inks[/>\s*svg$/.test(selector) ? "mark" : "text"];
        kind.panel.add(token);
        if (!BETWEEN_ROWS.test(selector) && repaintedBy.get(selector)?.size !== 2) {
          kind["active row"].add(token);
        }
      }
    }
    expect([...inks.text.panel].sort()).toEqual(
      ["accent-bright", "text-muted", "text-primary", "text-secondary"],
    );
    expect([...inks.text["active row"]].sort()).toEqual(
      ["accent-bright", "text-primary", "text-secondary"],
    );
    expect([...inks.mark.panel]).toEqual(["text-muted"]);
    expect([...inks.mark["active row"]]).toEqual(["text-muted"]);

    // The `+` reference picker and the project pickers share the raised
    // panel and the accent tint, and draw a path the same way: muted at rest,
    // `--text-secondary` on a highlighted row. Their inks are the ones
    // measured above, on the same two surfaces.
    expect(extractRuleBody(
      css,
      ".messaging-surface-picker__panel,\n.project-picker__pop,\n.branch-picker__menu,\n.reference-picker__pop",
    )).toContain("background: var(--bg-panel-elevated);");
    const pickerRules = collectAppCssRules();
    const pickerRule = (selector: string): string =>
      pickerRules.find((rule) => rule.selector.split(/,\s*/).includes(selector))?.body ?? "";
    // A hovered row takes the neutral wash, not the tint; its path lifts the
    // same way, and the hover wash is measured below with the tint's inks.
    for (const [row, paintRule, fill] of [
      [
        ".project-picker__row:hover:not(:disabled)",
        ".project-picker__row:hover:not(:disabled):not(:focus-visible):not(.is-cursor)",
        "surface-overlay-hover",
      ],
      [".project-picker__row:focus-visible:not(:disabled)", ".project-picker__row:focus-visible:not(:disabled)", "accent-soft"],
      [
        ".messaging-surface-picker__list .project-picker__row.is-cursor",
        ".messaging-surface-picker__list .project-picker__row.is-cursor",
        "accent-soft",
      ],
      [
        ".reference-picker__row:hover:not(:disabled)",
        ".reference-picker__row:hover:not(:disabled):not(:focus-visible)",
        "surface-overlay-hover",
      ],
      [".reference-picker__row:focus-visible:not(:disabled)", ".reference-picker__row:focus-visible:not(:disabled)", "accent-soft"],
    ] as const) {
      const path = row.includes("reference-picker")
        ? ".reference-picker__row-path"
        : ".project-picker__row-path";
      expect(pickerRule(paintRule), paintRule).toContain(`background: var(--${fill});`);
      expect(pickerRule(path), path).toContain("color: var(--text-muted);");
      expect(pickerRule(`${row} ${path}`), `${row} ${path}`)
        .toContain("color: var(--text-secondary);");
    }

    // Tangerine is held to plain AA, as its own blocks are.
    const TANGERINE_TEXT_FLOOR = 4.5;
    const TANGERINE_MARK_FLOOR = 3;
    const root = extractRootTokens(css);
    const appearances = {
      "tangerine-dark": root,
      "tangerine-light": {
        ...root,
        ...extractTokensForSelector(css, ':root[data-theme="light"]'),
      },
      ...themes,
    };
    for (const [name, theme] of Object.entries(appearances)) {
      const tangerine = name.startsWith("tangerine-");
      const panel = paint(theme, theme["bg-panel-elevated"], "#000000");
      const surfaces = {
        panel,
        "active row": paint(theme, theme["accent-soft"], panel),
        // Every ink a highlighted row can show is measured on the hover wash
        // too: a hovered row repaints the same parts with the same tokens.
        "hovered row": paint(theme, theme["surface-overlay-hover"], panel),
      };
      const misses: string[] = [];
      for (const [kind, reach] of Object.entries(inks)) {
        const floor = kind === "text"
          ? (tangerine ? TANGERINE_TEXT_FLOOR : TEXT_FLOOR)
          : (tangerine ? TANGERINE_MARK_FLOOR : MARK_FLOOR);
        for (const [surface, background] of Object.entries(surfaces)) {
          const reached = surface === "hovered row" ? reach["active row"] : reach[surface as keyof typeof reach];
          for (const token of reached) {
            if (contrastRatio(paint(theme, theme[token], background), background) < floor) {
              misses.push(`${token} on the ${surface}`);
            }
          }
        }
      }
      expect(misses, name).toEqual([]);
    }
  });

  it("lifts a highlighted option's supporting text off --text-muted in every theme", () => {
    // Select, the composer's dropdowns, the send menu, and the messaging
    // surface picker each set a muted second line under an option's name, on
    // a raised panel whose highlighted row lays the 12% accent tint. Muted
    // text on that tint is 4.37:1 in Tangerine, so the highlighted row lifts
    // it to `--text-secondary`, as the picker paths above do. The inks are
    // read from each menu's own rules and measured on the surface each one
    // meets: the base ink on the panel, the lifted ink on the tinted row.
    const rules = collectAppCssRules();
    const declared = (selector: string, property: "background" | "color"): string | undefined => {
      const pattern = new RegExp(`(?:^|[;\\s])${property}:\\s*var\\(--([a-z0-9-]+)\\)`);
      for (const rule of rules) {
        if (!rule.selector.split(/,\s*/).includes(selector)) continue;
        const token = rule.body.match(pattern)?.[1];
        if (token) return token;
      }
      return undefined;
    };
    const composerOptionRows = [
      { tint: '.composer-dropdown__option:hover:not([aria-disabled="true"])' },
      { tint: '.composer-dropdown__option:focus-visible:not([aria-disabled="true"])' },
    ];
    const menus = [
      {
        panel: ".select-listbox",
        text: ".select-option__description",
        rows: [{ tint: ".select-option.is-active" }],
      },
      {
        panel: ".composer-dropdown__menu",
        text: ".composer-dropdown__option-description",
        rows: composerOptionRows,
      },
      {
        panel: ".composer-dropdown__menu",
        text: ".composer-thread-options__note",
        rows: composerOptionRows,
      },
      {
        // A disabled item takes no tint, so its description keeps the
        // base ink, measured on the panel.
        panel: ".composer__schedule-menu",
        text: ".composer__schedule-menu-item-description",
        rows: [
          {
            tint: ".composer__schedule-menu-item:hover",
            row: '.composer__schedule-menu-item:hover:not([aria-disabled="true"])',
          },
          {
            tint: ".composer__schedule-menu-item:focus-visible",
            row: '.composer__schedule-menu-item:focus-visible:not([aria-disabled="true"])',
          },
        ],
      },
      {
        panel: ".messaging-surface-picker__panel",
        text: ".messaging-surface-picker__context",
        rows: [
          {
            // Hover takes the neutral wash, not the tint (UI-THEME.md,
            // "Hover is not a selection"), and lifts the context the same way.
            tint: ".project-picker__row:hover:not(:disabled):not(:focus-visible):not(.is-cursor)",
            row: ".messaging-surface-picker__list .project-picker__row:hover:not(:disabled)",
            fill: "surface-overlay-hover",
          },
          {
            tint: ".project-picker__row:focus-visible:not(:disabled)",
            row: ".messaging-surface-picker__list .project-picker__row:focus-visible:not(:disabled)",
          },
          { tint: ".messaging-surface-picker__list .project-picker__row.is-cursor" },
        ],
      },
    ];
    type MenuRow = { tint: string; row?: string; fill?: "accent-soft" | "surface-overlay-hover" };
    const reach = {
      panel: new Set<string>(),
      "active row": new Set<string>(),
      "hovered row": new Set<string>(),
    };
    for (const { panel, text, rows } of menus as Array<{ panel: string; text: string; rows: MenuRow[] }>) {
      expect(declared(panel, "background"), panel).toBe("bg-panel-elevated");
      const rest = declared(text, "color");
      expect(rest, text).toBe("text-muted");
      reach.panel.add(rest ?? "");
      for (const { tint, row = tint, fill = "accent-soft" } of rows) {
        expect(declared(tint, "background"), tint).toBe(fill);
        const lifted = declared(`${row} ${text}`, "color");
        expect(lifted, `${row} ${text}`).toBe("text-secondary");
        reach[fill === "accent-soft" ? "active row" : "hovered row"].add(lifted ?? "");
      }
    }

    // Tangerine is held to plain AA, as its own blocks are.
    const TANGERINE_TEXT_FLOOR = 4.5;
    const root = extractRootTokens(css);
    const appearances = {
      "tangerine-dark": root,
      "tangerine-light": {
        ...root,
        ...extractTokensForSelector(css, ':root[data-theme="light"]'),
      },
      ...themes,
    };
    for (const [name, theme] of Object.entries(appearances)) {
      const floor = name.startsWith("tangerine-") ? TANGERINE_TEXT_FLOOR : TEXT_FLOOR;
      const panel = paint(theme, theme["bg-panel-elevated"], "#000000");
      const surfaces = {
        panel,
        "active row": paint(theme, theme["accent-soft"], panel),
        "hovered row": paint(theme, theme["surface-overlay-hover"], panel),
      };
      const misses: string[] = [];
      for (const [surface, background] of Object.entries(surfaces)) {
        for (const token of reach[surface as keyof typeof reach]) {
          const ratio = contrastRatio(paint(theme, theme[token], background), background);
          if (ratio < floor) misses.push(`${token} on the ${surface}: ${ratio.toFixed(2)}`);
        }
      }
      expect(misses, name).toEqual([]);
    }
  });

  it("keeps the text and accent ladders in emphasis order", () => {
    for (const [name, theme] of Object.entries(themes)) {
      const backgrounds = textBackgrounds(theme);
      const ratio = (token: string): number => worstCase(theme, token, backgrounds);
      expect(ratio("text-primary"), name).toBeGreaterThan(ratio("text-secondary"));
      expect(ratio("text-secondary"), name).toBeGreaterThan(ratio("text-muted"));
      expect(ratio("accent-bright"), name).toBeGreaterThan(ratio("accent-strong"));
      expect(ratio("accent-strong"), name).toBeGreaterThan(ratio("accent"));
    }
  });

  it("keeps each accent ramp step visible", () => {
    // Hover and pressed states swap --accent for --accent-strong (the
    // incident explorer's token bars). Retuning --accent alone in Latte left
    // the pair 1.007:1 apart, so the swap drew nothing. The tightest designed
    // step is Phosphor's 1.030:1.
    const RAMP_STEP_FLOOR = 1.025;
    for (const [name, theme] of Object.entries(themes)) {
      const color = (token: string): string => paint(theme, theme[token], "#000000");
      expect(contrastRatio(color("accent"), color("accent-strong")), `${name}: accent to strong`)
        .toBeGreaterThanOrEqual(RAMP_STEP_FLOOR);
      expect(contrastRatio(color("accent-strong"), color("accent-bright")), `${name}: strong to bright`)
        .toBeGreaterThanOrEqual(RAMP_STEP_FLOOR);
    }
  });

  it("keeps borrowed palettes on their upstream colors unless AA moves them", () => {
    // Each token starts from Catppuccin's own color. One that clears its
    // floor there keeps it; one that fails moves by lightness only, so it
    // lands just above the floor instead of wherever it looked right.
    // Latte's text ladder is the exception: subtext0 needs AA, which leaves
    // no room under Catppuccin's text, so primary darkens to keep a ladder.
    const UPSTREAM: Record<string, Record<string, string>> = {
      "catppuccin-mocha": {
        "text-primary": "#cdd6f4",
        "text-secondary": "#bac2de",
        "text-muted": "#a6adc8",
        accent: "#fab387",
        "danger-base": "#f38ba8",
        "danger-text": "#f38ba8",
        "danger-text-light": "#eba0ac",
        "success-text": "#a6e3a1",
        "info-text": "#89b4fa",
        "info-teal": "#94e2d5",
        "brand-purple": "#cba6f7",
        "status-ok": "#a6e3a1",
        "status-warning": "#f9e2af",
        "status-error": "#eba0ac",
        "status-suspended": "#6c7086",
        "usage-series-2": "#89b4fa",
        "usage-series-3": "#94e2d5",
        "usage-series-4": "#cba6f7",
        "usage-series-5": "#f9e2af",
      },
      "catppuccin-latte": {
        "text-muted": "#6c6f85",
        accent: "#fe640b",
        "accent-fill": "#fe640b",
        "danger-base": "#d20f39",
        "danger-text": "#d20f39",
        "danger-text-light": "#e64553",
        "success-text": "#40a02b",
        "info-text": "#1e66f5",
        "info-teal": "#179299",
        "brand-purple": "#8839ef",
        "status-ok": "#40a02b",
        "status-warning": "#df8e1d",
        "status-warning-text": "#df8e1d",
        "status-error": "#e64553",
        "status-suspended": "#9ca0b0",
        "usage-series-2": "#1e66f5",
        "usage-series-3": "#179299",
        "usage-series-4": "#8839ef",
        "usage-series-5": "#df8e1d",
      },
    };
    const MARKS = ["danger-base", "status-suspended", "status-warning", "usage-series-2", "usage-series-3", "usage-series-4", "usage-series-5"];
    const SOFT: Record<string, string> = {
      "danger-text": "danger-soft",
      "success-text": "success-soft",
      "info-text": "info-soft",
    };
    /** [worst-case contrast, floor] for a token as the AA tests measure it,
     *  with the 0.05 of margin app.css tunes to. */
    const measure = (theme: Record<string, string>, token: string): [number, number] => {
      const backgrounds = textBackgrounds(theme);
      if (MARKS.includes(token)) {
        const flat = ["bg-app", "bg-sidebar", "bg-panel", "bg-panel-elevated", "bg-panel-hover", "bg-input"]
          .map((name) => paint(theme, theme[name], "#000000"));
        return [worstCase(theme, token, flat), MARK_FLOOR];
      }
      if (token === "accent-fill") {
        return [contrastRatio(theme["button-text"], paint(theme, theme[token], "#000000")), TEXT_FLOOR];
      }
      const soft = SOFT[token];
      const tinted = soft
        ? backgrounds.map((background) => paint(theme, theme[soft], background))
        : [];
      return [worstCase(theme, token, [...backgrounds, ...tinted]), TEXT_FLOOR];
    };
    for (const [name, upstream] of Object.entries(UPSTREAM)) {
      const theme = themes[name];
      for (const [token, color] of Object.entries(upstream)) {
        if (theme[token] === color) continue;
        const [atUpstream, floor] = measure({ ...theme, [token]: color }, token);
        expect(atUpstream, `${name}: ${token} moved off ${color}, which passes`)
          .toBeLessThan(floor);
        expect(measure(theme, token)[0], `${name}: ${token} moved past the floor`)
          .toBeLessThan(floor + 0.3);
      }
    }
  });

  it("draws each theme picker swatch from its theme's own tokens", () => {
    // The swatches show every theme while one renders, so they are literal
    // copies on :root; a retuned block must retune its swatch too.
    const root = extractRootTokens(css);
    const swatched = {
      "tangerine-dark": root,
      "tangerine-light": {
        ...root,
        ...extractTokensForSelector(css, ':root[data-theme="light"]'),
      },
      ...themes,
    };
    for (const [name, theme] of Object.entries(swatched)) {
      for (const [part, token] of [
        ["app", "bg-app"],
        ["sidebar", "bg-sidebar"],
        ["accent", "accent"],
        ["text", "text-primary"],
      ]) {
        expect(root[`theme-swatch-${name}-${part}`], `${name}: ${part}`)
          .toBe(theme[token]);
      }
    }
  });

  it("never paints hover or raised surfaces in the color they sit on", () => {
    // Thread rows hover in the sidebar and the panel, and secondary buttons
    // and cards sit raised on the panel. A hover or raised token equal to
    // the surface under it draws nothing, which is how both Solarized
    // themes first shipped. A hover one step off the surface draws nothing
    // either: Catppuccin Latte's thread rows hovered at 1.02:1 in the
    // sidebar, and Tangerine light's at 1.036:1. Every other theme's hover
    // steps at least 1.048:1.
    const HOVER_STEP_FLOOR = 1.04;
    const root = extractRootTokens(css);
    const hovered = {
      "tangerine-dark": root,
      "tangerine-light": {
        ...root,
        ...extractTokensForSelector(css, ':root[data-theme="light"]'),
      },
      ...themes,
    };
    for (const [name, theme] of Object.entries(hovered)) {
      const surface = (token: string): string => paint(theme, theme[token], "#000000");
      expect(
        contrastRatio(surface("bg-panel-hover"), surface("bg-panel")),
        `${name}: hover on the panel`,
      ).toBeGreaterThanOrEqual(HOVER_STEP_FLOOR);
      expect(
        contrastRatio(surface("bg-panel-hover"), surface("bg-sidebar")),
        `${name}: hover in the sidebar`,
      ).toBeGreaterThanOrEqual(HOVER_STEP_FLOOR);
      expect(surface("bg-panel-elevated"), `${name}: raised on the panel`)
        .not.toBe(surface("bg-panel"));
    }
  });

  it("keeps non-text marks at their stated floor on every flat surface", () => {
    for (const [name, theme] of Object.entries(themes)) {
      const flat = [
        "bg-app",
        "bg-sidebar",
        "bg-panel",
        "bg-panel-elevated",
        "bg-panel-hover",
        "bg-input",
      ].map((token) => paint(theme, theme[token], "#000000"));
      // --status-warning draws dots, strokes, and meters; its text twin is
      // measured at the text floor above.
      for (const token of [
        "danger-base",
        "status-suspended",
        "status-warning",
        "usage-series-1",
        "usage-series-2",
        "usage-series-3",
        "usage-series-4",
        "usage-series-5",
      ]) {
        expect(worstCase(theme, token, flat), `${name}: ${token}`)
          .toBeGreaterThanOrEqual(MARK_FLOOR);
      }
    }
  });

  it("keeps every palette's own terminal ANSI colors", () => {
    // Programs pick ANSI colors without knowing the background, and the
    // terminal is where operators compare PwrAgent with their own setup, so
    // a borrowed palette's terminal stays upstream even below AA.
    expect(blockFor("catppuccin-latte")).toMatchObject({
      "terminal-ansi-black": "#5c5f77",
      "terminal-ansi-green": "#40a02b",
      "terminal-ansi-yellow": "#df8e1d",
      "terminal-ansi-white": "#acb0be",
      "terminal-ansi-bright-white": "#bcc0cc",
    });
    expect(blockFor("catppuccin-mocha")).toMatchObject({
      "terminal-ansi-black": "#45475a",
      "terminal-ansi-yellow": "#f9e2af",
      "terminal-ansi-white": "#bac2de",
    });
  });

  it("gives Gray and Blue their own ANSI colors, readable on their canvas", () => {
    // Gray and Blue have no upstream terminal. Borrowing Tangerine's, which
    // is tuned for pure black and pure white, put yellow and bright green
    // near 2:1 on both light canvases and red under 3:1 on Gray Dark.
    const ansi = [
      "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
    ].flatMap((color) => [color, `bright-${color}`]);
    for (const theme of ["gray-dark", "gray-light", "blue-dark", "blue-light"]) {
      const light = LIGHT_THEMES.includes(theme);
      const block = blockFor(theme);
      for (const color of ansi) {
        expect(block[`terminal-ansi-${color}`], `${theme}: ${color}`).toMatch(/^#[0-9a-f]{6}$/);
        // Black on a dark canvas and bright white on a light one are drawn
        // as backgrounds (VS Code's convention), not as text.
        if (color === (light ? "bright-white" : "black")) continue;
        expect(
          contrastRatio(block[`terminal-ansi-${color}`], themes[theme]["terminal-bg"]),
          `${theme}: ${color}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("puts --button-text and --accent-on ink only on --accent-fill", () => {
    // Latte fills with peach under dark ink and reads accent as a darker
    // orange; a rule that paints ink on --accent is dark text on rust.
    const offenders = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, , body]) =>
        /background(?:-color)?:\s*var\(--accent(?:-strong|-bright)?\)/.test(body)
        && /(?:^|[;\s])color:\s*var\(--(?:button-text|accent-on)\)/.test(body))
      .map(([, selector]) => selector.trim());
    expect(offenders).toEqual([]);
  });

  it("keeps Solarized's canonical canvas and terminal", () => {
    // Text moves off Solarized's values only as far as AA needs; the
    // surfaces and the terminal stay the published palette.
    expect(blockFor("solarized-dark")).toMatchObject({
      "bg-app": "#002b36",
      "bg-sidebar": "#073642",
      "terminal-bg": "#002b36",
      "terminal-fg": "#839496",
      "terminal-ansi-red": "#dc322f",
      "terminal-ansi-blue": "#268bd2",
    });
    expect(blockFor("solarized-light")).toMatchObject({
      "bg-app": "#fdf6e3",
      "bg-sidebar": "#eee8d5",
      "terminal-bg": "#fdf6e3",
      "terminal-ansi-red": "#dc322f",
      "terminal-ansi-blue": "#268bd2",
    });
  });

  it("keeps diff rows, intraline marks, codeblock focus rings, and diff toggles accessible across all themes", () => {
    const root = extractRootTokens(css);
    const allThemes = {
      "tangerine-dark": root,
      "tangerine-light": {
        ...root,
        ...extractTokensForSelector(css, ':root[data-theme="light"]'),
      },
      ...themes,
    };

    const readBackground = (selector: string): string => {
      const rule = extractRuleBody(css, selector);
      const match = rule.match(/background:\s*([^;]+);/);
      expect(match?.[1], `background in ${selector}`).toBeDefined();
      return match![1].trim();
    };

    const rowAddedBgExpr = readBackground(
      ".transcript-diff__row--added,\n.transcript-diff__split-cell--added",
    );
    const rowRemovedBgExpr = readBackground(
      ".transcript-diff__row--removed,\n.transcript-diff__split-cell--removed",
    );
    const intralineAddedBgExpr = readBackground(".transcript-diff__intraline--added");
    const intralineRemovedBgExpr = readBackground(".transcript-diff__intraline--removed");

    const fgTokens = [
      "text-primary",
      "text-secondary",
      "text-muted",
      "syntax-foreground",
      "syntax-token-comment",
      "syntax-token-keyword",
      "syntax-token-string",
      "syntax-token-function",
      "syntax-token-constant",
      "syntax-token-parameter",
      "syntax-token-string-expression",
      "syntax-token-punctuation",
      "syntax-token-link",
      "success-text",
      "danger-text",
    ];

    for (const [themeName, theme] of Object.entries(allThemes)) {
      const panel = paint(theme, theme["bg-panel"], "#000000");
      const surfaces: Array<[string, string]> = [
        ["row-added", paint(theme, rowAddedBgExpr, panel)],
        ["row-removed", paint(theme, rowRemovedBgExpr, panel)],
        ["intraline-added", paint(theme, intralineAddedBgExpr, paint(theme, rowAddedBgExpr, panel))],
        ["intraline-removed", paint(theme, intralineRemovedBgExpr, paint(theme, rowRemovedBgExpr, panel))],
      ];
      for (const [surfaceName, bg] of surfaces) {
        for (const fgToken of fgTokens) {
          const fg = paint(theme, `var(--${fgToken})`, bg);
          expect(
            contrastRatio(fg, bg),
            `${themeName}: ${fgToken} on ${surfaceName}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }

    // Code block pre focus ring stays inside the overflow:hidden frame.
    expect(extractRuleBody(css, ".transcript-codeblock .transcript-message__pre:focus-visible"))
      .toContain("outline-offset: -2px;");

    // Code block header chrome is non-selectable during cross-message native copies.
    expect(extractRuleBody(css, ".transcript-codeblock__header"))
      .toContain("user-select: none;");

    // Diff Unified/Split toggles meet the 24px WCAG 2.2 target-size floor.
    expect(extractRuleBody(css, ".transcript-diff__mode-button"))
      .toMatch(/min-height:\s*24px;/);
  });
});
