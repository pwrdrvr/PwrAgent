import "@testing-library/jest-dom/vitest";
import { Profiler, type ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownRenderingOptionsProvider } from "../../../lib/markdown-rendering-options";
import { scopeDesktopApiToFederationTarget } from "../../../lib/federation-desktop-api";
import { getCachedSyntaxHighlight } from "../syntax-highlight";
import { ThreadMarkdown } from "../ThreadMarkdown";
import { TableScrollContainer } from "../TableScrollContainer";
import { findMarkdownAnchorTarget } from "../markdown-anchors";
import { HtmlPreviewPreferencesProvider } from "../../../lib/html-preview-preferences";
import { buildDirectoryReferenceMarkdown } from "../../../lib/directory-references";
import { pressEscape, pressTab, walkTab } from "../../../test/tab-walk";

const copyText = vi.hoisted(() => vi.fn(async (
  text: string,
  desktopApi?: { copyText?: (value: string) => Promise<void> },
) => {
  await desktopApi?.copyText?.(text);
}));
const copyTextWithHtml = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../lib/copy-text", () => ({ copyText, copyTextWithHtml }));

afterEach(() => {
  copyText.mockClear();
  copyTextWithHtml.mockClear();
});

const sanitizedReviewFindingsTable = `| # | Sev | File | Issue | Fix |
|---:|:---:|---|---|---|
| 1 | P1 | [InvoiceDispatcher.scala (line 48)](/Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/invoice/InvoiceDispatcher.scala:48) | A retry-suppressed invoice falls through to the standard path because fallback only checks \`queuedInvoices.isEmpty\`. Why it matters: \`enforce=true\` can still make a second provider call and emit a duplicate notice after suppression was explicitly requested, so throttling does not reliably reduce calls or preserve invoice semantics. | Distinguish "normal no invoice ready" from terminal states like \`Retry suppressed\`; only fallback on intentional misses. |
| 2 | P2 | [LedgerWindow.scala (line 16)](/Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/window/LedgerWindow.scala:16) | \`LedgerIdentity\` drops \`tenantId\` when normalizing matched cache items. Why it matters: the existing cache counting treats \`(tenantId, accountId, periodId, bucketId)\` as the unique ledger identity, so two tenants with the same period/bucket ids are merged and can cross-throttle each other. | Include \`tenantId\` in \`LedgerIdentity\`, \`stableKey\`, sorting, and tests. |
| 3 | P2 | [AttemptObservation.scala (line 56)](/Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/window/AttemptObservation.scala:56) | \`observedCalls\` excludes failures, while \`Failure\` still counts as an attempted provider call. Why it matters: \`minObservedCalls\` is based on wins and losses only, so a failure-heavy bucket can remain sparse indefinitely and continue sending 100% of traffic during an outage pattern. | Use \`attempts\` for the minimum call threshold and keep win-ratio math on wins/losses, or rename the threshold and test failure-heavy behavior explicitly. |
| 4 | P2 | [InvoiceDispatcher.scala (line 87)](/Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/invoice/InvoiceDispatcher.scala:87) | The no-cache path always gives pacing an empty matched-account set, which becomes an allow-without-bucket decision. Why it matters: \`billing.enforce=true\` silently has no effect for \`createWithoutCache\` and no observations are accumulated even though pacing is enabled. | Fail fast or disable enforcement when the active-account cache is unavailable, or introduce a deliberate fallback bucket if no-cache pacing is expected to work. |
| 5 | P3 | [LedgerController.scala (line 72)](/Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/window/LedgerController.scala:72) | The deterministic sampling key is customer/page scoped and has no per-opportunity component. Why it matters: repeated requests from the same customer for the same bucket in one interval all make the same allow/throttle decision, and missing/shared customer ids can turn a configured probability into all-or-nothing behavior. | Include a stable opportunity/request identifier, or at least the full targeting tuple, in the sampling key and add tests for repeated same-customer requests. |`;

const malformedHandoffBody = [
  "We reproduced and fixed the cereal-pouring bug.",
  "",
  "Root cause:",
  "The editor button still had a delegate and received mouseUp.",
  "",
  "Fix:",
  "In `BreakfastEditorViewController.pourCerealButtonClicked(_:)`, handle cereal pouring by",
  "command/title as well as object identity:",
  "",
  "```swift",
  "} else if button === pourButton || button.titleText == \"POUR CEREAL\" {",
  "    pourCerealIntoBowl()",
  "}",
  "```",
  "",
  "Regression test:",
  "1. Creates several cereal boxes.",
  "2. Sends mouseDown/mouseUp to the visible editor `POUR CEREAL` button.",
  "3. Asserts the serving-size sheet opens.",
  "",
  "Related hardening:",
  "- Add diagnostic logs for pour button mouseUp.",
].join("\n");

const malformedHandoff = `\`\`\`text\n${malformedHandoffBody}\n\`\`\``;

// Regression fixture based on Codex's response to Problem 1.20 in:
// IAP Proofs Workshop 2021 Lecture Notes
// https://uma.mit.edu/static/media/allLectures.c2be766b.pdf
//
// The source PDF and Codex rollout are intentionally not vendored.
const problem120MathMarkdown = String.raw`Problem 1.20 is a good early logic exercise: it makes you translate carefully between symbols and ordinary language, especially noticing the scope of “every,” “there exists,” and “unique.”

1. \(\forall a\in\mathbb R,\;2a\in\mathbb R\)

   “Twice every real number is a real number.” True: the reals are closed under multiplication.

2. \(\exists a\in A:=\{1,2,7,5,2\}\) such that \(2a\in A\)

   “There is an element of \(A\) whose double is also in \(A\).” True: take \(a=1\), so \(2a=2\). The repeated \(2\) does nothing; sets ignore duplicates.

3. “Every natural number has a unique integer which is its negative.”

   \[
   \forall a\in\mathbb N,\;\exists!b\in\mathbb Z\text{ such that }b=-a.
   \]

   True. For each natural number \(a\), the one integer that works is \(-a\).

   One small teaching observation: the preceding example writes \(\exists b\), not \(\exists!b\), despite saying “unique.” It’s still effectively fine here because the equation \(b=-a\) determines only one \(b\), but I’d use \(\exists!\) to make the translation exact.

4. “There is a number which when multiplied with any other number, results in the original number.”

   Read in the usual intended way:

   \[
   \exists a\in\mathbb R\;\forall b\in\mathbb R,\;a b=b.
   \]

   This is true: \(a=1\), the multiplicative identity.

The fourth is the most valuable one, because the English is slightly ambiguous. “Original number” could conceivably mean \(a\), which would instead describe \(0\): \(0\cdot b=0\). In context, though, it almost surely means the “other number” \(b\), so the intended answer is \(1\).`;

describe("ThreadMarkdown", () => {
  it("keeps home paths and approximate benchmark values literal", () => {
    const text = "Bench results ~/github core 660663entries0errors: adaptive max16 default10s 11.064s CPU4.77 history1->2@10s; interval1s 6.663s CPU6.82 history1,2,4,2,1,2; 250ms6.989s CPU7.98 oscillatory 1..8. Baseline fixed4~3.49-4.15 CPU7-8;16~3.06-3.59 CPU22-23.";
    const { container } = render(<ThreadMarkdown text={text} />);

    expect(container.querySelector("del")).toBeNull();
    expect(container.querySelector("p")?.textContent).toBe(text);
  });

  it("requires double tildes for strikethrough while preserving code and escapes", () => {
    const { container } = render(
      <ThreadMarkdown text={String.raw`~literal~ and ~~deleted~~ and \~\~escaped\~\~ and ` + "`~~code~~`"} />,
    );

    expect(container.querySelectorAll("del")).toHaveLength(1);
    expect(container.querySelector("del")).toHaveTextContent("deleted");
    expect(container.querySelector("p")).toHaveTextContent("~literal~ and deleted and ~~escaped~~ and ~~code~~");
    expect(container.querySelector("code")).toHaveTextContent("~~code~~");
  });

  it("renders markdown formatting and local file links", () => {
    render(
      <ThreadMarkdown
        text={"Use **bold** text and open [`AGENTS.md`](/Users/fixture-user/PwrAgent/AGENTS.md)."}
      />
    );

    expect(screen.getByText("bold", { selector: "strong" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "AGENTS.md" })).toHaveAttribute(
      "href",
      "file:///Users/fixture-user/PwrAgent/AGENTS.md"
    );
    expect(screen.getByRole("link", { name: "AGENTS.md" })).toHaveAttribute(
      "data-tooltip",
      "Open /Users/fixture-user/PwrAgent/AGENTS.md"
    );
    expect(
      screen.getByRole("link", { name: "AGENTS.md" }).querySelector('[role="button"]')
    ).toBeNull();
  });

  it("keeps inline code link text navigable instead of turning it into a copy control", () => {
    render(
      <ThreadMarkdown text={"Read [`npm install`](https://example.com/install)."} />
    );

    const link = screen.getByRole("link", { name: "npm install" });
    const code = link.querySelector<HTMLElement>("code.transcript-message__code");
    expect(link).toHaveAttribute("href", "https://example.com/install");
    expect(code).toHaveTextContent("npm install");
    expect(link.querySelector('[role="button"]')).toBeNull();
    expect(fireEvent.click(code!)).toBe(true);
  });

  it("tildifies PwrAgent file-link tooltips inside the home directory", () => {
    const windowWithHomeDir = window as Window & { __pwragentHomeDir?: string };
    const previousHomeDir = windowWithHomeDir.__pwragentHomeDir;
    windowWithHomeDir.__pwragentHomeDir = "/Users/fixture-user";

    try {
      render(
        <ThreadMarkdown
          text={"Open [`AGENTS.md`](/Users/fixture-user/PwrAgent/AGENTS.md)."}
        />
      );

      expect(screen.getByRole("link", { name: "AGENTS.md" })).toHaveAttribute(
        "data-tooltip",
        "Open ~/PwrAgent/AGENTS.md"
      );
    } finally {
      windowWithHomeDir.__pwragentHomeDir = previousHomeDir;
    }
  });

  it("shows a POSIX home-relative path in the PwrAgent document header", async () => {
    const windowWithHomeDir = window as Window & { __pwragentHomeDir?: string };
    const previousHomeDir = windowWithHomeDir.__pwragentHomeDir;
    windowWithHomeDir.__pwragentHomeDir = "/Users/fixture-user";

    try {
      render(
        <ThreadMarkdown
          desktopApi={{
            readMarkdownFile: vi.fn(async (request: { path: string }) => ({
              path: request.path,
              content: "# AGENTS",
            })),
          }}
          text={"Open [`AGENTS.md`](/Users/fixture-user/PwrAgent/AGENTS.md)."}
        />
      );

      fireEvent.click(screen.getByRole("link", { name: "AGENTS.md" }));

      // The folder is shown home-relative, and copies the full path.
      const folder = await screen.findByRole("button", { name: "~/PwrAgent, copy path" });
      expect(folder).toHaveTextContent(/^~\/PwrAgent$/);
      expect(folder).toHaveAttribute("data-tooltip", "~/PwrAgent/AGENTS.md");
    } finally {
      windowWithHomeDir.__pwragentHomeDir = previousHomeDir;
    }
  });

  it("leaves LaTeX untypeset when experimental math rendering is disabled", () => {
    const { container } = render(
      <ThreadMarkdown text={String.raw`Literal \(a=1\).`} />
    );

    expect(container.querySelector(".katex")).toBeNull();
    expect(container).toHaveTextContent("Literal (a=1).");
  });

  it("stops typesetting immediately when experimental math rendering is disabled", async () => {
    // This assertion is about the enabled -> disabled transition, not the
    // latency of the provider's first lazy module fetch. Warm the same module
    // before mounting so renderer load cannot consume waitFor's readiness
    // window on a busy Windows worker.
    await import("../../../lib/markdown-math-runtime");
    const text = String.raw`Toggle \(a=1\).`;
    const { container, rerender } = render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown text={text} />
      </MarkdownRenderingOptionsProvider>
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".katex")).toHaveLength(1);
    });

    rerender(
      <MarkdownRenderingOptionsProvider mathEnabled={false}>
        <ThreadMarkdown text={text} />
      </MarkdownRenderingOptionsProvider>
    );

    expect(container.querySelector(".katex")).toBeNull();
    expect(container).toHaveTextContent("Toggle (a=1).");
  });

  it("renders Codex inline and display LaTeX from the Problem 1.20 fixture", async () => {
    const { container } = render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown text={problem120MathMarkdown} />
      </MarkdownRenderingOptionsProvider>
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".katex")).toHaveLength(23);
    });

    const texSources = Array.from(
      container.querySelectorAll("annotation[encoding='application/x-tex']")
    ).map((annotation) => annotation.textContent);

    expect(problem120MathMarkdown).toHaveLength(1_599);
    expect(container.querySelectorAll(".katex")).toHaveLength(23);
    expect(container.querySelectorAll(".katex-display")).toHaveLength(2);
    expect(container.querySelectorAll("ol > li")).toHaveLength(4);
    expect(texSources).toContain(String.raw`\forall a\in\mathbb R,\;2a\in\mathbb R`);
    expect(texSources).toContain(
      String.raw`\forall a\in\mathbb N,\;\exists!b\in\mathbb Z\text{ such that }b=-a.`
    );
    expect(texSources).toContain(
      String.raw`\exists a\in\mathbb R\;\forall b\in\mathbb R,\;a b=b.`
    );
    expect(container.querySelector(".katex-error")).toBeNull();
  });

  it("keeps currency and LaTeX-looking code literal around rendered math", async () => {
    const { container } = render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown
          text={[
            String.raw`A $5 part and a $10 part remain currency beside \(a=1\).`,
            "",
            "Inline code: `\\(notMath\\)`",
            "",
            "```tex",
            String.raw`\[notMath\]`,
            "```",
          ].join("\n")}
        />
      </MarkdownRenderingOptionsProvider>
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".katex")).toHaveLength(1);
    });
    expect(container).toHaveTextContent("A $5 part and a $10 part remain currency");
    expect(container.querySelector("code.transcript-message__code")).toHaveTextContent(
      String.raw`\(notMath\)`
    );
    expect(container.querySelector("pre code")).toHaveTextContent(
      String.raw`\[notMath\]`
    );
  });

  it("renders single-dollar proof notation together with display math", async () => {
    const expressions = [
      String.raw`\lambda\ge1`, "A", "B", String.raw`x,y,u,v\in\{0,1\}^{\lambda}`,
      "(x,y)", "(u,v)", "(x,u)", "(y,v)", "s",
      String.raw`O(\lambda)`, String.raw`2^{O(\lambda)}`,
    ];
    const { container } = render(<MarkdownRenderingOptionsProvider mathEnabled>
      <ThreadMarkdown text={[
        expressions.map((tex) => `$${tex}$`).join(", "),
        "",
        String.raw`\[`,
        String.raw`s\le 2\lambda`,
        String.raw`\]`,
      ].join("\n")} />
    </MarkdownRenderingOptionsProvider>);
    await waitFor(() => {
      expect(container.querySelectorAll(".katex")).toHaveLength(expressions.length + 1);
    });
    expect(Array.from(container.querySelectorAll("annotation[encoding='application/x-tex']"))
      .map((node) => node.textContent)).toEqual([...expressions, String.raw`s\le 2\lambda`]);
    expect(container.querySelectorAll(".katex-display")).toHaveLength(1);
    expect(container.querySelector(".katex-error")).toBeNull();
  });

  it("loads math for a single-dollar expression at a GFM table cell boundary", async () => {
    const { container } = render(<MarkdownRenderingOptionsProvider mathEnabled>
      <ThreadMarkdown text={"|Value|\n|---|\n|$x$|"} />
    </MarkdownRenderingOptionsProvider>);
    await waitFor(() => {
      expect(container.querySelectorAll("td .katex")).toHaveLength(1);
    });
    expect(container.querySelector("annotation[encoding='application/x-tex']")).toHaveTextContent("x");
    expect(container.querySelector("td")).toHaveAttribute("data-cell-math", "only");
  });

  it("marks standalone math table cells without disabling wrapping on mixed prose and inline math cells", async () => {
    const markdown = [
      String.raw`| $f(x)$ | Complexity $O(n)$ | Plain |`,
      "| --- | --- | --- |",
      String.raw`| $\sum_{i=1}^{n} \frac{a_i x_i + b_i y_i}{\sqrt{c_i^2 + d_i^2}}$ | This algorithm achieves $O(n \log n)$ worst-case time across balanced trees. | Plain text |`,
    ].join("\n");

    const { container } = render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown text={markdown} />
      </MarkdownRenderingOptionsProvider>,
    );

    await waitFor(() => {
      expect(container.querySelectorAll("table .katex")).toHaveLength(4);
    });

    const headers = Array.from(container.querySelectorAll("thead th"));
    expect(headers[0]).toHaveAttribute("data-cell-math", "only");
    expect(headers[1]).not.toHaveAttribute("data-cell-math");
    expect(headers[2]).not.toHaveAttribute("data-cell-math");

    const cells = Array.from(container.querySelectorAll("tbody td"));
    expect(cells[0]).toHaveAttribute("data-cell-math", "only");
    expect(cells[0]?.querySelector(".katex")).not.toBeNull();
    expect(cells[1]).toHaveAttribute("data-col-kind", "prose");
    expect(cells[1]).not.toHaveAttribute("data-cell-math");
    expect(cells[1]?.querySelector(".katex")).not.toBeNull();
    expect(cells[2]).not.toHaveAttribute("data-cell-math");
  });

  it.each([
    ["*", "*", "em"], ["**", "**", "strong"],
    ["_", "_", "em"], ["__", "__", "strong"],
    ["~~", "~~", "del"], ["***", "***", "em strong"],
    ["**_", "_**", "strong em"],
  ])("preserves prices before negative math inside %s formatting", async (open, close, selector) => {
    const { container } = render(<MarkdownRenderingOptionsProvider mathEnabled>
      <ThreadMarkdown text={`Parts cost $5 and $10. Formula ${open}$-x$${close}.`} />
    </MarkdownRenderingOptionsProvider>);
    await waitFor(() => {
      expect(container.querySelectorAll(".katex")).toHaveLength(1);
    });
    expect(container).toHaveTextContent("Parts cost $5 and $10. Formula");
    expect(container.querySelector(`${selector} .katex`)).not.toBeNull();
    expect(container.querySelector("annotation[encoding='application/x-tex']")).toHaveTextContent("-x");
  });

  it("renders later and list-continuation math without consuming broken text", async () => {
    const { container } = render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown
          text={[
            String.raw`Broken \( text; valid \(x\).`,
            "",
            "- item",
            String.raw`    \(y\)`,
          ].join("\n")}
        />
      </MarkdownRenderingOptionsProvider>
    );

    await waitFor(() => {
      expect(container.querySelectorAll(".katex")).toHaveLength(2);
    });
    expect(container).toHaveTextContent("Broken ( text; valid");
    expect(
      Array.from(
        container.querySelectorAll("annotation[encoding='application/x-tex']"),
      ).map((annotation) => annotation.textContent),
    ).toEqual(["x", "y"]);
    expect(container.querySelector("li .katex")).not.toBeNull();
  });

  it.each([
    ["$x$", 1],
    ["$2^{10}$", 1],
    ["$V^*$", 1],
    ["$x * y$", 1],
    ["$5 and $10 beside $A$", 1],
    ["$5-$10 beside $A$", 1],
    ["Prices $5 and $10. Formula ($A$). Code: `$B$`.", 1],
    ["Prices $5 and $10. Formula ($-x$).", 1],
    ["Price $5.00; allowance ($-1$).", 1],
    [String.raw`Prices $5 and $10. Formula ($\lambda$). Code: ` + "`$B$`.", 1],
    ["$ x$ and $y $ beside $A$", 1],
    ["$x\ny$ beside $A$", 1],
    ["$x$10 beside $A$", 1],
    ["$x$foo beside $A$", 1],
    [String.raw`\$x\$ beside $A$`, 1],
    ["`$x$` beside $A$", 1],
    ["```txt\n$x$\n```\n\n$A$", 1],
    ["    $x$\n\n$A$", 1],
    ["> $A$\n\n- $B$", 2],
    ["$$x$$", 1],
    ["$$$x$$$", 1],
    ["$$\nx", 1],
    ["```math\nx\n```", 1],
    ["~~~math\nx\n~~~", 1],
    ["> ```math\n> x\n> ```", 1],
    ["- ```math\n  x\n  ```", 1],
    ["```m&#97;th\nx\n```", 1],
    ["~~~&#109;ath\nx\n~~~", 1],
    ["```math extra\nx\n```", 1],
    ["`$$literal$$`", 0],
    [String.raw`\\(literal\\)`, 0],
    ["```txt\n$$literal$$\n```", 0],
    ["    $$literal$$", 0],
    ["```mathematica\nx\n```", 0],
  ])("preserves supported syntax and code escaping: %s", async (text, count) => {
    // Use the real parser on both sides: a source hint may be a false positive,
    // but gating must not change the prior renderer's output.
    const { markdownMathRuntime } = await import("../../../lib/markdown-math-runtime");
    const { default: ReactMarkdown } = await import("react-markdown");
    const baseline = render(<ReactMarkdown
      remarkPlugins={markdownMathRuntime.remarkPlugins}
      rehypePlugins={markdownMathRuntime.rehypePlugins}
    >{markdownMathRuntime.normalize(text)}</ReactMarkdown>);
    expect(baseline.container.querySelectorAll(".katex")).toHaveLength(count);
    const view = render(<MarkdownRenderingOptionsProvider mathEnabled>
      <ThreadMarkdown text={text} />
    </MarkdownRenderingOptionsProvider>);
    await waitFor(() => {
      expect(view.container.querySelectorAll(".katex")).toHaveLength(count);
    });
    expect(view.container.querySelector(".katex-error")).toBeNull();
  });

  it.each(["$x$", String.raw`\(x\)`, String.raw`\[x\]`, "$$x$$", "~~~math\nx\n~~~"])(
    "renders math streamed one character at a time: %s", async (text) => {
      const view = render(<MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown text="" />
      </MarkdownRenderingOptionsProvider>);
      for (let end = 1; end <= text.length; end += 1) {
        view.rerender(<MarkdownRenderingOptionsProvider mathEnabled>
          <ThreadMarkdown text={text.slice(0, end)} />
        </MarkdownRenderingOptionsProvider>);
      }
      await waitFor(() => {
        expect(view.container.querySelectorAll(".katex")).toHaveLength(1);
      });
    },
  );

  it("opens local files in the configured editor through the separate editor button", async () => {
    const openApplication = vi.fn(async () => ({ opened: true as const }));

    render(
      <ThreadMarkdown
        applications={{
          editors: [
            {
              id: "vscode",
              kind: "editor",
              name: "VS Code",
              source: "application",
              appPath: "/Applications/Visual Studio Code.app",
              canOpenWorkspace: true,
            },
            {
              id: "zed",
              kind: "editor",
              name: "Zed",
              source: "application",
              appPath: "/Applications/Zed.app",
              canOpenWorkspace: true,
            },
          ],
          terminals: [],
          preferredEditorId: { value: "zed", source: "config" },
          preferredTerminalId: { value: "", source: "default" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        desktopApi={{ openApplication }}
        text={"I updated [AGENTS.md](/repo/PwrAgent/AGENTS.md:17)."}
      />
    );

    fireEvent.click(screen.getByRole("link", { name: "AGENTS.md" }), { altKey: true });

    await waitFor(() => {
      expect(openApplication).toHaveBeenCalledWith({
        applicationId: "zed",
        kind: "editor",
        targetPath: "/repo/PwrAgent/AGENTS.md",
        targetLine: 17,
        targetColumn: undefined,
      });
    });
  });

  it("opens Markdown-linked images in PwrAgent instead of the configured editor", () => {
    const onOpenImage = vi.fn();
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const sourceUrl = "file:///Users/fixture-user/.codex/worktrees/pwrgit/build/dmg-background.png";
    const imagePart = {
      type: "image" as const,
      url: `pwragent-image://file/${encodeURIComponent(sourceUrl)}`,
      sourceUrl,
      alt: "dmg-background.png",
    };

    render(
      <ThreadMarkdown
        applications={{
          editors: [
            {
              id: "vscode",
              kind: "editor",
              name: "VS Code",
              source: "application",
              appPath: "/Applications/Visual Studio Code.app",
              canOpenWorkspace: true,
            },
          ],
          terminals: [],
          preferredEditorId: { value: "vscode", source: "config" },
          preferredTerminalId: { value: "", source: "default" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        desktopApi={{ openApplication }}
        imageParts={[imagePart]}
        onOpenImage={onOpenImage}
        text={"The branded DMG background is at [dmg-background.png](/Users/fixture-user/.codex/worktrees/pwrgit/build/dmg-background.png)."}
      />
    );

    const link = screen.getByRole("link", { name: "dmg-background.png" });
    expect(link).toHaveAttribute("href", imagePart.url);
    expect(link).toHaveAttribute("title", "Open image in PwrAgent");

    fireEvent.click(link);

    expect(onOpenImage).toHaveBeenCalledWith(imagePart);
    expect(openApplication).not.toHaveBeenCalled();
  });

  it("opens Windows image links without consuming separators before punctuation", () => {
    const onOpenImage = vi.fn();
    const imagePart = {
      type: "image" as const, url: "pwragent-image://file/cached",
      sourceUrl: "file:///D:/work/.local/mockup.png",
    };
    render(<ThreadMarkdown
      text={String.raw`[Preview](D:\work\.local\mockup.png)`}
      imageParts={[imagePart]}
      onOpenImage={onOpenImage}
    />);
    const link = screen.getByRole("link", { name: "Preview" });
    expect(link).toHaveAttribute("href", imagePart.url);
    fireEvent.click(link);
    expect(onOpenImage).toHaveBeenCalledWith(imagePart);
  });

  it.each([
    ["angle path with literal percent", "[pct](</work/100% done.png>)", "pct", "file:///work/100%25%20done.png"],
    ["angle path with literal hash", "[hash](</work/shot #1.png>)", "hash", "file:///work/shot%20%231.png"],
    ["double slash path", "[dup](/work//shot.png)", "dup", "file:///work/shot.png"],
    ["leading double slash POSIX path", "[leading](//work/shot.png)", "leading", "file:///work/shot.png"],
    ["dotdot path", "[dotdot](/work/nested/../shot.png)", "dotdot", "file:///work/shot.png"],
    ["Windows balanced parens", String.raw`[winparens](C:\work\shot(1).png)`, "winparens", "file:///C:/work/shot(1).png"],
    ["Windows nested brackets with parens", String.raw`[Run [1]](C:\work\shot(1).png)`, "Run [1]", "file:///C:/work/shot(1).png"],
    ["Windows dotdot path", String.raw`[windotdot](C:\work\nested\..\shot.png)`, "windotdot", "file:///C:/work/shot.png"],
    ["Windows lowercase drive", String.raw`[winlower](c:\work\shot.png)`, "winlower", "file:///C:/work/shot.png"],
    ["Windows file URL double slash", "[windup](file:///C:/work//shot.png)", "windup", "file:///C:/work/shot.png"],
    ["UNC file URL dotdot", "[unc](file://server/share/nested/../shot.png)", "unc", "file://server/share/shot.png"],
    ["malformed percent file URL", "[badpct](file:///work/100%ZZ.png)", "badpct", "file:///work/100%25ZZ.png"],
    ["CommonMark file autolink", "<file:///work/shot.png>", "file:///work/shot.png", "file:///work/shot.png"],
    ["file localhost with query", "[host](file://localhost/work/shot.png?v=1)", "host", "file:///work/shot.png"],
    ["parens with fragment", "[parens](file:///work/shot(1).png#view=fit)", "parens", "file:///work/shot(1).png"],
    ["reference link", "[ref][r1]\n\n[r1]: file:///work/shot.png", "ref", "file:///work/shot.png"],
    ["nested brackets", "[Run [1] shot](/work/shot.png:1)", "Run [1] shot", "file:///work/shot.png"],
  ])("opens %s in the built-in lightbox instead of OS Preview", (_label, text, linkName, sourceUrl) => {
    const onOpenImage = vi.fn();
    const openPath = vi.fn(async () => ({ opened: true as const }));
    const imagePart = {
      type: "image" as const,
      url: "pwragent-image://file/cached-image",
      sourceUrl,
    };
    render(<ThreadMarkdown
      desktopApi={{ openPath }}
      text={text}
      imageParts={[imagePart]}
      onOpenImage={onOpenImage}
    />);
    const link = screen.getByRole("link", { name: linkName });
    expect(link).toHaveAttribute("href", imagePart.url);
    expect(link).toHaveAttribute("title", "Open image in PwrAgent");
    fireEvent.click(link);
    expect(onOpenImage).toHaveBeenCalledWith(imagePart);
    expect(openPath).not.toHaveBeenCalled();
  });

  it("renders Markdown images with malformed percent sequences without throwing URIError", () => {
    const unmaterialized = render(
      <ThreadMarkdown text={String.raw`![bad](file:///work/100%ZZ.png) ![win](C:\work\100%ZZ.png)`} />,
    );
    expect(unmaterialized.container.textContent).toContain("![bad](/work/100%ZZ.png)");
    expect(unmaterialized.container.textContent).toContain(String.raw`![win](C:\work\100%ZZ.png)`);

    const materialized = render(
      <ThreadMarkdown
        text="![bad](file:///work/100%ZZ.png)"
        imageParts={[{
          type: "image",
          url: "pwragent-image://file/cached-badpct",
          sourceUrl: "file:///work/100%25ZZ.png",
        }]}
      />,
    );
    expect(materialized.container.querySelector(".thread-markdown__image-literal")).toBeNull();
  });

  it.each([undefined, "File pull is disabled on the owning machine.", "The owning machine does not support file pull.", "Remote machine disconnected."])("keeps remote Markdown reads in the local modal: %s", async (error) => {
    const federationTarget = { scope: "remote" as const, instanceId: "owner" };
    const thread = { backend: "codex" as const, threadId: "owner-thread" };
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const readMarkdownFile = vi.fn(async () => ({ path: "/remote/report.md", ...(error ? { error } : { content: "# Remote report" }) }));
    render(<ThreadMarkdown
      desktopApi={scopeDesktopApiToFederationTarget({ readMarkdownFile, openApplication }, federationTarget)}
      fileViewerContext={{ key: "owner-thread", title: "Files", thread }}
      text="Read [the report](/remote/report.md)."
    />);
    fireEvent.click(screen.getByRole("link", { name: "the report" }));
    expect(await screen.findByRole("dialog", { name: "Markdown document: the report" })).toBeInTheDocument();
    if (error) expect(await screen.findByText(error)).toBeInTheDocument();
    else expect(await screen.findByRole("heading", { name: "Remote report" })).toBeInTheDocument();
    expect(readMarkdownFile).toHaveBeenCalledWith({ path: "/remote/report.md", thread, federationTarget });
    expect(openApplication).not.toHaveBeenCalled();
  });

  it("opens HTML file links in a sandboxed preview, honoring the scripts setting", async () => {
    let navigate: ((event: { url: string; frameName: string }) => void) | undefined;
    const readMarkdownFile = vi.fn(async (request: { path: string }) => ({
      path: request.path,
      content: request.path.endsWith("appendix.html")
        ? "<h1>Appendix</h1>"
        : '<h1>Brief</h1><a href="appendix.html">Appendix</a>',
    }));

    render(
      <HtmlPreviewPreferencesProvider runScripts>
        <ThreadMarkdown
          desktopApi={{
            readMarkdownFile,
            readHtmlPreviewAssets: vi.fn(async () => ({ assets: [], skipped: [] })),
            onHtmlPreviewNavigation: (callback) => {
              navigate = callback;
              return () => undefined;
            },
          }}
          text="The brief is at [brief.html](/work/brief/brief.html)."
        />
      </HtmlPreviewPreferencesProvider>,
    );

    fireEvent.click(screen.getByRole("link", { name: "brief.html" }));

    expect(await screen.findByRole("dialog", { name: "HTML document: brief.html" }))
      .toBeInTheDocument();
    const frame = await screen.findByTitle("HTML preview: brief.html");
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain("<h1>Brief</h1>");
    expect(screen.getByRole("button", { name: "Copy HTML" })).toBeInTheDocument();

    act(() => navigate?.({ url: "https://example.org/", frameName: document.querySelector("iframe")!.name }));
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Link from the page" })).toBeNull();
    expect(frame).toBeInTheDocument();

    const link = new URL("https://local-file.pwragent.invalid");
    link.searchParams.set("path", "/work/brief/appendix.html");
    act(() => navigate?.({ url: link.href, frameName: document.querySelector("iframe")!.name }));
    fireEvent.click(screen.getByRole("button", { name: "Open" }));

    expect(await screen.findByRole("dialog", { name: "HTML document: appendix.html" }))
      .toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByTitle("HTML preview: appendix.html").getAttribute("srcdoc"))
        .toContain("<h1>Appendix</h1>");
    });
  });

  it.each(["Markdown", "JSON"])("opens %s file links in a document modal and keeps the editor icon separate", async (kind) => {
    const fileName = kind === "JSON" ? "widget.json" : "AGENTS.md";
    const content = kind === "JSON" ? '{"title":"Widget","enabled":true}' : "# AGENTS\n\nUse the repo guidance.";
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));
    const copyPath = vi.fn(async () => undefined);
    const readMarkdownFile = vi.fn(async (request: { path: string }) => ({
      path: request.path,
      content,
    }));

    render(
      <ThreadMarkdown
        applications={{
          editors: [
            {
              id: "zed",
              kind: "editor",
              name: "Zed",
              source: "application",
              appPath: "/Applications/Zed.app",
              canOpenWorkspace: true,
            },
          ],
          terminals: [],
          preferredEditorId: { value: "zed", source: "config" },
          preferredTerminalId: { value: "", source: "default" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        desktopApi={{
          copyText: copyPath,
          openApplication,
          openMarkdownFileViewer,
          readMarkdownFile,
        }}
        fileViewerContext={{
          key: "codex:thread-1",
          title: "Files - Thread title",
          threadTitle: "Thread title",
          projectPath: "/repo/PwrAgent",
        }}
        text={`I updated [${fileName}](${kind === "JSON" ? "file://" : ""}/repo/PwrAgent/${fileName}:17).`}
      />
    );

    expect(screen.getByRole("link", { name: fileName })).toHaveAttribute(
      "data-tooltip",
      `Preview ${fileName} (Alt+Click to open in Zed)`
    );
    expect(document.querySelector(".thread-markdown__editor-link")).toBeNull();

    fireEvent.click(screen.getByRole("link", { name: fileName }), { altKey: true });

    await waitFor(() => {
      expect(openApplication).toHaveBeenCalledWith({
        applicationId: "zed",
        kind: "editor",
        targetPath: `/repo/PwrAgent/${fileName}`,
        targetLine: 17,
        targetColumn: undefined,
      });
    });

    openApplication.mockClear();
    fireEvent.click(screen.getByRole("link", { name: fileName }));

    expect(await screen.findByRole("dialog", { name: `${kind} document: ${fileName}` }))
      .toBeInTheDocument();
    expect(readMarkdownFile).toHaveBeenCalledWith({
      path: `/repo/PwrAgent/${fileName}`,
    });
    if (kind === "JSON") {
      expect(await screen.findByLabelText("JSON contents")).toHaveTextContent('"title": "Widget"');
    } else {
      expect(screen.getByRole("heading", { name: "AGENTS" })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: `Copy ${kind}` }));
    await waitFor(() => expect(copyPath).toHaveBeenCalledWith(content));
    expect(openApplication).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "/repo/PwrAgent, copy path" }));
    await waitFor(() => {
      expect(copyPath).toHaveBeenCalledWith(`/repo/PwrAgent/${fileName}`);
    });

    fireEvent.click(screen.getByRole("button", { name: "Open in detached files window" }));

    await waitFor(() => {
      expect(openMarkdownFileViewer).toHaveBeenCalledWith({
        context: {
          key: "codex:thread-1",
          title: "Files - Thread title",
          threadTitle: "Thread title",
          projectPath: "/repo/PwrAgent",
        },
        editorApplication: expect.objectContaining({
          id: "zed",
          name: "Zed",
        }),
        file: {
          path: `/repo/PwrAgent/${fileName}`,
          label: fileName,
          line: 17,
          column: undefined,
        },
      });
    });
  });

  it.each([
    ["config.yaml", "YAML", "service:\n  replicas: 3\n  region: us-west-2"],
    ["pyproject.toml", "TOML", "[project]\nname = \"example\"\nversion = \"0.3.1\""],
    ["events.jsonl", "JSON Lines", '{"t":0}\n{"t":1}\n{"t":2}'],
    ["build.log", "Text", "start\nwarn: slow step\ndone"],
  ])("previews %s at its linked line", async (fileName, kind, content) => {
    const readMarkdownFile = vi.fn(async (request: { path: string }) => ({ path: request.path, content }));
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    render(
      <ThreadMarkdown
        desktopApi={{ openApplication, readMarkdownFile }}
        text={`See [${fileName}](/repo/PwrAgent/${fileName}:2).`}
      />
    );

    fireEvent.click(screen.getByRole("link", { name: fileName }));

    const dialog = await screen.findByRole("dialog", { name: `${kind} document: ${fileName}` });
    const contents = await within(dialog).findByRole("region", { name: `${kind} contents` });
    expect(contents.querySelector('[data-state="target"]')).toHaveAttribute("data-line", "2");
    expect(within(dialog).getByRole("button", { name: `Copy ${kind === "Text" ? "text" : kind}` }))
      .toBeInTheDocument();
    expect(openApplication).not.toHaveBeenCalled();
  });

  it("opens source code links with the OS default and offers separate editor buttons", async () => {
    const readMarkdownFile = vi.fn();
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const openPath = vi.fn(async () => ({ opened: true as const }));
    render(
      <ThreadMarkdown
        applications={{
          editors: [
            {
              id: "zed",
              kind: "editor",
              name: "Zed",
              source: "application",
              appPath: "/Applications/Zed.app",
              canOpenWorkspace: true,
            },
          ],
          terminals: [],
          preferredEditorId: { value: "zed", source: "config" },
          preferredTerminalId: { value: "", source: "default" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        desktopApi={{ openApplication, openPath, readMarkdownFile }}
        text={"Open [.env](/repo/PwrAgent/.env) and [main.py](/repo/PwrAgent/main.py)."}
      />
    );

    expect(document.querySelector(".thread-markdown__editor-link")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: ".env" }));
    expect(openPath).toHaveBeenCalledWith({ path: "/repo/PwrAgent/.env" });
    expect(openApplication).not.toHaveBeenCalled();
    expect(readMarkdownFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Source code opens in the in-app viewer on plain click.
    fireEvent.click(screen.getByRole("link", { name: "main.py" }));
    expect(await screen.findByRole("dialog", { name: "Code document: main.py" }))
      .toBeInTheDocument();
    expect(readMarkdownFile).toHaveBeenCalledWith({ path: "/repo/PwrAgent/main.py" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));

    // Alt+Click opens either file directly in the configured editor.
    fireEvent.click(screen.getByRole("link", { name: ".env" }), { altKey: true });
    fireEvent.click(screen.getByRole("link", { name: "main.py" }), { altKey: true });
    await waitFor(() => expect(openApplication).toHaveBeenCalledTimes(2));
  });

  it("passes local file link line and column metadata to the configured editor via Alt+Click and context menu", async () => {
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const revealPath = vi.fn(async () => ({ opened: true as const }));
    const copyText = vi.fn(async () => undefined);

    const { container } = render(
      <ThreadMarkdown
        applications={{
          editors: [
            {
              id: "vscode",
              kind: "editor",
              name: "VS Code",
              source: "application",
              appPath: "/Applications/Visual Studio Code.app",
              canOpenWorkspace: true,
            },
          ],
          terminals: [],
          preferredEditorId: { value: "vscode", source: "config" },
          preferredTerminalId: { value: "", source: "default" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        desktopApi={{ openApplication, revealPath, copyText, platform: "darwin" }}
        text={"Open [source](/repo/PwrAgent/src/main.ts:12:4)."}
      />
    );

    expect(container.querySelector(".thread-markdown__editor-link")).toBeNull();
    const link = screen.getByRole("link", { name: "source" });
    fireEvent.click(link, { altKey: true });

    await waitFor(() => {
      expect(openApplication).toHaveBeenCalledWith({
        applicationId: "vscode",
        kind: "editor",
        targetPath: "/repo/PwrAgent/src/main.ts",
        targetLine: 12,
        targetColumn: 4,
      });
    });

    openApplication.mockClear();
    fireEvent.contextMenu(link, { clientX: 80, clientY: 90 });
    const menu = await screen.findByRole("menu", { name: "File actions for source" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Open in VS Code/ }));
    expect(openApplication).toHaveBeenCalledWith({
      applicationId: "vscode",
      kind: "editor",
      targetPath: "/repo/PwrAgent/src/main.ts",
      targetLine: 12,
      targetColumn: 4,
    });

    fireEvent.contextMenu(link, { clientX: 80, clientY: 90 });
    const revealMenu = await screen.findByRole("menu", { name: "File actions for source" });
    fireEvent.click(within(revealMenu).getByRole("menuitem", { name: "Reveal in Finder" }));
    expect(revealPath).toHaveBeenCalledWith({ path: "/repo/PwrAgent/src/main.ts" });

    fireEvent.contextMenu(link, { clientX: 80, clientY: 90 });
    const copyMenu = await screen.findByRole("menu", { name: "File actions for source" });
    fireEvent.click(within(copyMenu).getByRole("menuitem", { name: "Copy path" }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith("/repo/PwrAgent/src/main.ts"));
  });

  it("renders a summary with many source-code links without per-link inline editor badges", async () => {
    const readMarkdownFile = vi.fn(async ({ path }: { path: string }) => ({
      path,
      content: "line 1\nline 2\nline 3\nline 4\nline 5\n",
    }));
    const files = Array.from({ length: 16 }, (_, index) =>
      `[module-${index}.tsx](/repo/src/module-${index}.tsx#L2-L4)`
    ).join(", ");
    const { container } = render(
      <ThreadMarkdown
        applications={{
          editors: [
            {
              id: "vscode",
              kind: "editor",
              name: "VS Code",
              source: "application",
              appPath: "/Applications/Visual Studio Code.app",
              canOpenWorkspace: true,
            },
          ],
          terminals: [],
          preferredEditorId: { value: "vscode", source: "config" },
          preferredTerminalId: { value: "", source: "default" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        desktopApi={{ readMarkdownFile, openApplication: vi.fn(async () => ({ opened: true as const })) }}
        text={`Updated ${files}.`}
      />,
    );

    expect(container.querySelectorAll(".thread-markdown__editor-link")).toHaveLength(0);
    expect(container.querySelectorAll(".app-icon")).toHaveLength(0);
    expect(screen.getAllByRole("link")).toHaveLength(16);

    fireEvent.click(screen.getByRole("link", { name: "module-3.tsx" }));
    const dialog = await screen.findByRole("dialog", { name: "Code document: module-3.tsx" });
    expect(
      [...dialog.querySelectorAll('[data-state="target"]')].map((line) => line.getAttribute("data-line")),
    ).toEqual(["2", "3", "4"]);
  });

  it("keeps bare repo paths and domain-like markdown filenames as plain text", () => {
    const { container } = render(
      <ThreadMarkdown
        text={
          "Open docs/plans/2026-05-02-001-feat-messaging-tool-update-verbosity-plan.md then notes.md and www.example.com."
        }
      />
    );

    expect(container).toHaveTextContent(
      "docs/plans/2026-05-02-001-feat-messaging-tool-update-verbosity-plan.md"
    );
    expect(container).toHaveTextContent("notes.md");
    expect(container).toHaveTextContent("www.example.com");
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("keeps explicit safe links clickable and rejects unsafe protocols", () => {
    render(
      <ThreadMarkdown
        text={
          "[Docs](https://example.com/docs) [Local](http://localhost:5173/status) [Plain HTTP](http://example.com) [Bad](javascript:alert(1))"
        }
      />
    );

    expect(screen.getByRole("link", { name: "Docs" })).toHaveAttribute(
      "href",
      "https://example.com/docs"
    );
    expect(screen.getByRole("link", { name: "Local" })).toHaveAttribute(
      "href",
      "http://localhost:5173/status"
    );
    expect(screen.queryByRole("link", { name: "Plain HTTP" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Bad" })).not.toBeInTheDocument();
  });

  it("ends a bare link at full-width punctuation and closes the bold around it", () => {
    const { container } = render(
      <ThreadMarkdown
        text={"请看https://example.com/docs，然后继续。\n\n**文档：https://example.com/guide**。"}
      />
    );

    const docs = screen.getByRole("link", { name: "https://example.com/docs" });
    expect(docs).toHaveAttribute("href", "https://example.com/docs");
    expect(docs.parentElement).toHaveTextContent("请看https://example.com/docs，然后继续。");
    const guide = screen.getByRole("link", { name: "https://example.com/guide" });
    expect(guide).toHaveAttribute("href", "https://example.com/guide");
    expect(guide.closest("strong")).toHaveTextContent("文档：https://example.com/guide");
    expect(container).not.toHaveTextContent("**");
  });

  it("opens a URL the model wrapped in a code span", () => {
    const issueUrl = "https://linear.app/pwrdrvr/issue/PWR-275/anchor-active-working-for-group";
    const { container } = render(
      <ThreadMarkdown
        text={`- Linear issue: **PWR-275** (\`${issueUrl}\`)\n- Dev server: \`http://localhost:5173/status\``}
      />
    );

    const issueLink = screen.getByRole("link", { name: issueUrl });
    expect(issueLink).toHaveAttribute("href", issueUrl);
    expect(issueLink).toHaveAttribute("target", "_blank");
    expect(issueLink).toHaveClass("transcript-message__link");
    // The span keeps its code face inside the link, as [`url`](url) does.
    expect(issueLink.querySelector("code.transcript-message__code")).toHaveTextContent(issueUrl);
    expect(screen.getByRole("link", { name: "http://localhost:5173/status" }))
      .toHaveAttribute("href", "http://localhost:5173/status");
    expect(container.querySelectorAll("a")).toHaveLength(2);
    expect(container.querySelector(".transcript-message__inline-code")).not.toBeInTheDocument();
  });

  it("keeps code spans that only look like URLs as copyable code", () => {
    render(
      <ThreadMarkdown
        text={[
          "`linear.app/pwrdrvr/issue/PWR-275`",
          "`http://example.com/plain-http`",
          "`javascript:alert(1)`",
          "`https://api.github.com/repos/{owner}/{repo}`",
          "`https://github.com/.../pull/1`",
          "`see https://example.com/docs`",
          // No thread navigation here, so a thread URL has nowhere to open.
          "`pwragent://thread/0198c6f2-3b1a-7c00-8000-000000000001`",
        ].join(" ")}
      />
    );

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /, copy inline code$/ })).toHaveLength(7);
  });

  it("does not link URLs inside fenced code blocks", () => {
    render(<ThreadMarkdown text={"```sh\ncurl https://example.com/api\n```"} />);

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("renders skill links as chips", () => {
    render(
      <ThreadMarkdown
        skills={[
          {
            name: "frontend-design",
            description: "Design and verify renderer UI work.",
            path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
            enabled: true,
          },
        ]}
        text={"Load [$frontend-design](/Users/fixture-user/.codex/skills/frontend-design/SKILL.md)"}
      />
    );

    expect(screen.getByText("$frontend-design")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "$frontend-design" })).not.toBeInTheDocument();
  });

  it("names the project on a sent chip when two skills share the name", () => {
    const releasePath = (project: string) =>
      `/Users/fixture-user/pwrdrvr/${project}/.agents/skills/release/SKILL.md`;
    render(
      <ThreadMarkdown
        desktopApi={{
          // Only present so the chip becomes the button that carries the
          // accessible name; this test never opens the viewer.
          readMarkdownFile: vi.fn(async (request: { path: string }) => ({
            path: request.path,
            content: "",
          })),
        }}
        skills={[
          {
            name: "release",
            description: "Release PwrSnap",
            path: releasePath("PwrSnap"),
            origin: { kind: "project", label: "PwrSnap", directoryIndex: 0 },
          },
          {
            name: "release",
            description: "Release PwrAgent",
            path: releasePath("PwrAgnt"),
            origin: { kind: "project", label: "PwrAgnt", directoryIndex: 1 },
          },
          {
            name: "slidev",
            description: "Build a deck",
            path: "/Users/fixture-user/.agents/skills/slidev/SKILL.md",
            origin: { kind: "personal", label: "Personal" },
          },
        ]}
        text={[
          `Ran [$release](${releasePath("PwrAgnt")})`,
          "and [$slidev](/Users/fixture-user/.agents/skills/slidev/SKILL.md)",
        ].join(" ")}
      />
    );

    const release = screen.getByText("$release").closest("[data-skill-chip]");
    expect(release).toHaveTextContent("PwrAgnt");
    // An `aria-label` replaces the contents it labels, so the project has to
    // be in it too - otherwise both chips announce as "View skill release".
    expect(release).toHaveAttribute(
      "aria-label",
      "View skill release from PwrAgnt",
    );
    // Nothing else answers to `$slidev`, so its chip stays bare.
    const slidev = screen.getByText("$slidev").closest("[data-skill-chip]");
    expect(slidev).not.toHaveTextContent("Personal");
    expect(slidev).toHaveAttribute("aria-label", "View skill slidev");
  });

  it("leaves a bare `$name` code span alone when several skills share the name", () => {
    const releasePath = (project: string) =>
      `/Users/fixture-user/pwrdrvr/${project}/.agents/skills/release/SKILL.md`;
    render(
      <ThreadMarkdown
        skills={[
          {
            name: "release",
            description: "Release PwrSnap",
            path: releasePath("PwrSnap"),
            origin: { kind: "project", label: "PwrSnap", directoryIndex: 0 },
          },
          {
            name: "release",
            description: "Release PwrAgent",
            path: releasePath("PwrAgnt"),
            origin: { kind: "project", label: "PwrAgnt", directoryIndex: 1 },
          },
        ]}
        text={"I will run `$release` next."}
      />
    );

    // The text names no file. A chip here would offer to open one of the two
    // at random, and half the time it would be the wrong project's.
    expect(screen.getByText("$release").closest("[data-skill-chip]")).toBeNull();
  });

  it("hydrates inline-code skill tokens from the live skill inventory", () => {
    const inspectSkillPath = [
      "/Users/fixture-user/github/PwrSuiteLab/.agents/skills",
      "inspect-macos-gha-runner/SKILL.md",
    ].join("/");
    const manageSkillPath = [
      "/Users/fixture-user/github/PwrSuiteLab/.agents/skills",
      "manage-macos-gha-runner/SKILL.md",
    ].join("/");

    const { container } = render(
      <ThreadMarkdown
        skills={[
          {
            name: "inspect-macos-gha-runner",
            description: "Collect read-only health evidence for a macOS runner.",
            path: inspectSkillPath,
            enabled: true,
          },
          {
            name: "manage-macos-gha-runner",
            description: "Pause, resume, start, and stop a macOS runner.",
            path: manageSkillPath,
            enabled: true,
          },
        ]}
        text={[
          "I’m using `$inspect-macos-gha-runner` to capture evidence and",
          "`$manage-macos-gha-runner` for the restart boundary.",
        ].join(" ")}
      />
    );

    expect(screen.getByText("$inspect-macos-gha-runner")
      .closest("[data-skill-chip]")).toBeInTheDocument();
    expect(screen.getByText("$manage-macos-gha-runner")
      .closest("[data-skill-chip]")).toBeInTheDocument();
    expect(container.querySelector(".transcript-message__inline-code")).not.toBeInTheDocument();
  });

  it("renders explicit SKILL.md links as chips without live skill inventory", () => {
    const skillPath = [
      "/Users/fixture-user/.codex/plugins/cache/openai-curated-remote/github",
      "0.1.8-2841cf9749ae/skills/yeet/SKILL.md",
    ].join("/");
    const { container } = render(
      <ThreadMarkdown
        text={`[Open the GitHub Publish Skill](${skillPath})`}
      />
    );

    const chip = screen.getByText("Open the GitHub Publish Skill")
      .closest("[data-skill-chip]");
    expect(chip).toBeInTheDocument();
    expect(chip).toHaveAttribute("draggable", "false");
    expect(screen.queryByRole("link", { name: "Open the GitHub Publish Skill" }))
      .not.toBeInTheDocument();
    expect(container.querySelector(".thread-markdown__editor-link")).toBeNull();

    fireEvent.contextMenu(chip!, { clientX: 120, clientY: 80 });
    expect(screen.getByRole("menuitem", { name: "Copy Skill Path" }))
      .toBeInTheDocument();
  });

  it("labels a SKILL.md link with its skill directory name", () => {
    const skillPath = [
      "/Users/fixture-user/pwrdrvr/PwrSuiteLab/.agents/skills",
      "restart-wedged-macos-gha-runner/SKILL.md",
    ].join("/");

    render(<ThreadMarkdown text={`[SKILL.md](${skillPath})`} />);

    expect(screen.getByText("restart-wedged-macos-gha-runner"))
      .toBeInTheDocument();
    expect(screen.queryByText("SKILL.md")).not.toBeInTheDocument();
  });

  it("shows skill paths and replaces text selection with skill file actions", async () => {
    const skillPath = "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md";
    const openApplication = vi.fn(async () => ({ opened: true as const }));
    const openMarkdownFileViewer = vi.fn(async () => ({ opened: true as const }));
    const readMarkdownFile = vi.fn(async () => ({
      path: skillPath,
      content: "# Frontend design\n\nVerify renderer UI work.",
    }));

    render(
      <ThreadMarkdown
        applications={{
          editors: [
            {
              id: "zed",
              kind: "editor",
              name: "Zed",
              source: "application",
              appPath: "/Applications/Zed.app",
              canOpenWorkspace: true,
            },
          ],
          terminals: [],
          preferredEditorId: { value: "zed", source: "config" },
          preferredTerminalId: { value: "", source: "default" },
          gh: {
            enabled: { value: false, source: "default" },
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
          git: {
            path: { value: "", source: "default" },
            discovery: { candidates: [] },
          },
        }}
        desktopApi={{ openApplication, openMarkdownFileViewer, readMarkdownFile }}
        skills={[
          {
            name: "frontend-design",
            description: "Design and verify renderer UI work.",
            path: skillPath,
            enabled: true,
          },
        ]}
        text={`Load [$frontend-design](${skillPath}:17:4)`}
      />
    );

    const chip = screen.getByRole("button", { name: "View skill frontend-design" });
    expect(chip).toHaveAttribute("draggable", "false");
    expect(chip).toHaveAttribute("aria-haspopup", "menu");

    fireEvent.mouseEnter(chip);
    expect(screen.getByRole("tooltip")).toHaveTextContent(skillPath);
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Right-click for skill actions",
    );

    const contextMenuEvent = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 80,
    });
    fireEvent(chip, contextMenuEvent);

    expect(contextMenuEvent.defaultPrevented).toBe(true);
    expect(screen.getByRole("menuitem", { name: "View Skill Markdown" }))
      .toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Open Skill Markdown in Zed" }))
      .toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Copy Skill Path" }))
      .toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Skill Path" }));
    expect(copyText).toHaveBeenCalledWith(skillPath);
    expect(chip).toHaveFocus();

    fireEvent.contextMenu(chip, { clientX: 120, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", { name: "View Skill Markdown" }));

    expect(await screen.findByRole("dialog", {
      name: "Markdown document: $frontend-design",
    })).toBeInTheDocument();
    expect(readMarkdownFile).toHaveBeenCalledWith({ path: skillPath });
    expect(screen.getByRole("heading", { name: "Frontend design" }))
      .toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Open in detached files window" }));
    await waitFor(() => {
      expect(openMarkdownFileViewer).toHaveBeenCalledWith(expect.objectContaining({
        file: {
          column: 4,
          label: "$frontend-design",
          line: 17,
          path: skillPath,
        },
      }));
    });

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.contextMenu(chip, { clientX: 120, clientY: 80 });
    fireEvent.click(screen.getByRole("menuitem", {
      name: "Open Skill Markdown in Zed",
    }));

    await waitFor(() => {
      expect(openApplication).toHaveBeenCalledWith({
        applicationId: "zed",
        kind: "editor",
        targetPath: skillPath,
        targetLine: 17,
        targetColumn: 4,
      });
    });
  });

  it("renders emoji, italic, strikethrough, and inline code", () => {
    render(
      <ThreadMarkdown
        text={"Calmer 😎 with *italic*, ~~struck~~, and `inline code`."}
      />
    );

    expect(screen.getByText("😎", { exact: false })).toBeInTheDocument();
    expect(screen.getByText("italic", { selector: "em" })).toBeInTheDocument();
    expect(screen.getByText("struck", { selector: "del" })).toBeInTheDocument();
    expect(
      screen.getByText("inline code", { selector: "code.transcript-message__code" })
    ).toBeInTheDocument();
  });

  it("preserves single newlines as visible line breaks", () => {
    const { container } = render(
      <ThreadMarkdown
        text={"Still Grok 4.\nWon't change no matter how many times you test.\nBuilt by xAI."}
      />
    );

    expect(container.querySelectorAll("br")).toHaveLength(2);
    expect(container).toHaveTextContent("Still Grok 4.");
    expect(container).toHaveTextContent("Built by xAI.");
  });

  it("renders thematic breaks between separate lists", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "- One",
          "- Two",
          "---",
          "- Second List - One",
          "- Second List - Two",
          "---",
          "- Third List - One",
          "- Third List - Two",
        ].join("\n")}
      />
    );

    expect(container.querySelectorAll("hr.transcript-message__rule")).toHaveLength(2);
    expect(container.querySelectorAll("ul.transcript-message__list")).toHaveLength(3);
    expect(screen.getByText("Second List - One")).toBeInTheDocument();
  });

  it.each([".", ")"])("preserves section numbers separated by unindented bullets (%s delimiter)", (delimiter) => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          `1${delimiter} First category:`,
          "- First finding",
          "",
          `2${delimiter} Second category:`,
          "- Second finding",
          "",
          `3${delimiter} Third category:`,
          "- Third finding",
          "",
          `4${delimiter} Fourth category:`,
          "- Fourth finding",
        ].join("\n")}
      />
    );

    const lists = container.querySelectorAll<HTMLOListElement>(".thread-markdown > ol");
    expect(Array.from(lists, (list) => list.start)).toEqual([1, 2, 3, 4]);
    expect(container.querySelectorAll(".thread-markdown > ul")).toHaveLength(4);
    expect(container.querySelector("ol ul")).toBeNull();
  });

  it("preserves nested list starts and indented bullets", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "5. Fifth category:",
          "   - Nested finding",
          "   - Another nested finding",
          "",
          "   9. Nested numbered finding",
          "   1. Next nested numbered finding",
          "6. Sixth category",
        ].join("\n")}
      />
    );

    const rootList = container.querySelector<HTMLOListElement>(".thread-markdown > ol");
    expect(rootList?.start).toBe(5);
    expect(rootList?.querySelectorAll(":scope > li")).toHaveLength(2);
    expect(rootList?.querySelectorAll(":scope > li:first-child > ul > li")).toHaveLength(2);
    const nestedList = rootList?.querySelector<HTMLOListElement>(":scope > li:first-child > ol");
    expect(nestedList?.start).toBe(9);
    expect(nestedList?.querySelectorAll(":scope > li")).toHaveLength(2);
    expect(container.querySelector(".thread-markdown > ul")).toBeNull();
  });

  it("preserves zero starts and explicit restarts after a thematic break", () => {
    const { container } = render(
      <ThreadMarkdown text={"0. Zero\n1. One\n\n---\n\n1. Restart\n1. Continue"} />
    );

    const lists = container.querySelectorAll<HTMLOListElement>(".thread-markdown > ol");
    expect(Array.from(lists, (list) => list.start)).toEqual([0, 1]);
    expect(Array.from(lists, (list) => list.querySelectorAll(":scope > li").length))
      .toEqual([2, 2]);
  });

  it("renders nested numbered lists instead of flattening them", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "1. Discord-specific fixes",
          "   1. Timestamp inbound immediately",
          "   2. Move breadcrumb lookups off the critical path",
          "   3. Add stage timings through startTurn",
          "2. Busted thread info cache",
          "   1. Resolve occupancy from cached thread state",
          "      1. Change the admission path as described",
          "   2. Keep Git enrichment out of reply admission",
          "      1. Do not wait on a 3 second full cache refresh",
        ].join("\n")}
      />
    );

    const rootList = container.querySelector(".thread-markdown > ol.transcript-message__list");
    expect(rootList).not.toBeNull();
    expect(rootList?.querySelectorAll(":scope > li")).toHaveLength(2);
    expect(rootList?.querySelectorAll(":scope > li:first-child > ol > li")).toHaveLength(3);
    expect(rootList?.querySelectorAll(":scope > li:last-child > ol > li")).toHaveLength(2);
    expect(
      rootList?.querySelectorAll(":scope > li:last-child > ol > li:first-child > ol > li"),
    ).toHaveLength(1);
    expect(container.querySelectorAll(".thread-markdown > ol > li")).toHaveLength(2);
    expect(screen.getByText("Discord-specific fixes")).toBeInTheDocument();
    expect(screen.getByText("Change the admission path as described")).toBeInTheDocument();
  });

  it("keeps composer-style hyphen-only bullet items visible", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "- One",
          "- Two",
          "- --",
          "- Three",
          "- Four",
          "- --",
          "- Five",
          "- Six",
        ].join("\n")}
      />
    );

    expect(container.querySelector("hr")).toBeNull();
    expect(container.querySelectorAll("ul.transcript-message__list")).toHaveLength(1);
    expect(screen.getAllByText("--")).toHaveLength(2);
  });

  it("renders GitHub-safe embedded HTML and strips dangerous tags and attributes", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "Use <em>safe</em> <kbd>Cmd</kbd> H<sub>2</sub>O and x<sup>2</sup>.",
          "",
          "<details>",
          "<summary>Language breakdown</summary>",
          "",
          "| Language | Files | SLOC |",
          "| --- | ---: | ---: |",
          "| TypeScript | 1,283 | 266,641 |",
          "",
          "</details>",
          "",
          '<script>window.__xss = true;</script><iframe src="https://evil.example"></iframe><style>body{display:none}</style><img src="https://example.com/a.png" onerror="alert(1)" /><a href="javascript:alert(1)" onclick="alert(2)">Bad link</a>',
        ].join("\n")}
      />
    );

    expect(container.querySelector("em")?.textContent).toBe("safe");
    expect(container.querySelector("kbd")?.textContent).toBe("Cmd");
    expect(container.querySelector("sub")?.textContent).toBe("2");
    expect(container.querySelector("sup")?.textContent).toBe("2");

    const details = container.querySelector("details.thread-markdown__details");
    expect(details).not.toBeNull();
    expect(details?.hasAttribute("open")).toBe(false);
    expect(details?.querySelector("summary.thread-markdown__summary")?.textContent).toBe(
      "Language breakdown"
    );
    const table = details?.querySelector("table.thread-markdown__table");
    expect(table).not.toBeNull();
    expect(table?.textContent).toContain("TypeScript");
    expect(table?.textContent).toContain("266,641");
    expect(details?.querySelectorAll("th")[1]?.style.textAlign).toBe("right");

    // Dangerous elements, event handlers, and javascript: URLs are stripped.
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("style")).toBeNull();
    expect(container.innerHTML).not.toContain("onerror");
    expect(container.innerHTML).not.toContain("onclick");
    expect(container.innerHTML).not.toContain("javascript:");
    expect(container.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(container.textContent).toContain("Bad link");
  });

  it("renders open details sections, nested details, and safe HTML tables with spans", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "<details open>",
          "<summary>Expanded section</summary>",
          "",
          "<table><thead><tr><th colspan=\"2\" align=\"center\">Metrics</th></tr></thead><tbody><tr><td>A</td><td align=\"right\">42</td></tr></tbody></table>",
          "",
          "<details>",
          "<summary>Nested section</summary>",
          "",
          "Inner paragraph.",
          "",
          "</details>",
          "</details>",
        ].join("\n")}
      />
    );

    const allDetails = container.querySelectorAll("details.thread-markdown__details");
    expect(allDetails).toHaveLength(2);
    expect(allDetails[0]?.hasAttribute("open")).toBe(true);
    expect(allDetails[1]?.hasAttribute("open")).toBe(false);
    expect(allDetails[0]?.querySelector("th")?.getAttribute("colspan")).toBe("2");
    expect(allDetails[0]?.querySelector("th")?.style.textAlign).toBe("center");
    expect(allDetails[0]?.querySelectorAll("td")[1]?.style.textAlign).toBe("right");
    expect(allDetails[1]?.textContent).toContain("Inner paragraph.");
  });

  it("preserves unknown angle-bracket tags as literal text even inside details blocks", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "Use <MyComponent> in prose.",
          "",
          "<details>",
          "<summary>Components</summary>",
          "",
          "Wraps <CustomTag> literally.",
          "",
          "</details>",
        ].join("\n")}
      />
    );

    expect(container.textContent).toContain("Use <MyComponent> in prose.");
    const details = container.querySelector("details.thread-markdown__details");
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain("Wraps <CustomTag> literally.");
  });

  it("keeps GFM footnote ids single-prefixed when embedded HTML is present", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "Note with footnote[^1].",
          "",
          "<details><summary>Extra</summary>",
          "",
          "Body text.",
          "",
          "</details>",
          "",
          "[^1]: Footnote body.",
        ].join("\n")}
      />
    );

    const footnoteItem = container.querySelector("li#user-content-fn-1");
    expect(footnoteItem).not.toBeNull();
    expect(container.querySelector('[id^="user-content-user-content-"]')).toBeNull();
    const footnoteRef = container.querySelector("a[data-footnote-ref]");
    expect(footnoteRef?.getAttribute("id")).toBe("user-content-fnref-1");
    expect(footnoteRef?.getAttribute("href")).toBe("#user-content-fn-1");
    const label = container.querySelector("section[data-footnotes] h2[id]");
    expect(label).toBeInTheDocument();
    expect(footnoteRef).toHaveAttribute("aria-describedby", label?.id);
  });

  it("preserves Windows drive-letter links and materialized images alongside embedded HTML", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "<details open><summary>Windows paths</summary>",
          "",
          "Open [file](C:/Projects/repo/app.ts) and see ![Preview](D:/a/PwrAgent/mockup.png).",
          "",
          "</details>",
        ].join("\n")}
        imageParts={[
          {
            type: "image",
            url: "pwragent-image://file/cached",
            sourceUrl: "file:///D:/a/PwrAgent/mockup.png",
          },
        ]}
      />
    );

    const link = container.querySelector<HTMLAnchorElement>("details a");
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("file://C:/Projects/repo/app.ts");
    expect(container.querySelector(".thread-markdown__image-literal")).toBeNull();
  });

  it("keeps allowHtml={false} when expanding a table into TableDocumentModal", () => {
    const { container } = render(
      <ThreadMarkdown
        allowHtml={false}
        text={[
          "| Column | Value |",
          "| --- | --- |",
          "| Safe | <em>literal</em> <!-- hidden-note --> |",
        ].join("\n")}
      />
    );

    expect(container.querySelector("em")).toBeNull();
    expect(container.textContent).toContain("<em>literal</em>");
    expect(container.textContent).toContain("<!-- hidden-note -->");

    const expandButton = screen.getByRole("button", { name: "Open table viewer" });
    fireEvent.click(expandButton);

    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("em")).toBeNull();
    expect(dialog.textContent).toContain("<em>literal</em>");
    expect(dialog.textContent).toContain("<!-- hidden-note -->");
  });

  it("resolves RTL direction on list items containing a details block", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "- <details>",
          "  <summary>تفاصيل بالعربية</summary>",
          "",
          "  محتوى عربي داخل القائمة.",
          "  </details>",
        ].join("\n")}
      />
    );

    const listItem = container.querySelector("li");
    const details = container.querySelector("details.thread-markdown__details");
    expect(details?.getAttribute("dir")).toBe("rtl");
    expect(listItem?.getAttribute("dir")).toBe("rtl");
  });

  it("keeps markdown-looking syntax literal inside fenced code blocks", () => {
    const { container } = render(
      <ThreadMarkdown
        skills={[
          {
            name: "frontend-design",
            description: "Design and verify renderer UI work.",
            path: "/Users/fixture-user/.codex/skills/frontend-design/SKILL.md",
            enabled: true,
          },
        ]}
        text={
          "````md\n```ts\nconst marker = \"**not bold**\";\n```\n[$frontend-design](/Users/fixture-user/.codex/skills/frontend-design/SKILL.md)\n![Preview](https://example.com/inside-code.png)\n````"
        }
      />
    );

    const codeBlock = container.querySelector("pre code");
    expect(codeBlock).not.toBeNull();
    expect(codeBlock?.textContent).toContain("**not bold**");
    expect(codeBlock?.textContent).toContain("[$frontend-design]");
    expect(codeBlock?.textContent).toContain("![Preview](https://example.com/inside-code.png)");
    expect(container.querySelector("pre strong")).toBeNull();
    expect(container.querySelector("pre .skill-chip")).toBeNull();
    expect(container.querySelector("pre img")).toBeNull();
  });

  it("does not escape hyphen-only lines after shorter nested code fences", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "````md",
          "```ts",
          "const marker = true;",
          "```",
          "- --",
          "````",
        ].join("\n")}
      />
    );

    const codeBlock = container.querySelector("pre code");
    expect(codeBlock).not.toBeNull();
    expect(codeBlock?.textContent).toContain("```ts");
    expect(codeBlock?.textContent).toContain("- --");
    expect(codeBlock?.textContent).not.toContain("- \\--");
    expect(container.querySelector("hr")).toBeNull();
  });

  it("keeps malformed handoff messages grouped when they contain language fences", () => {
    const { container } = render(<ThreadMarkdown text={malformedHandoff} />);

    const codeBlocks = Array.from(container.querySelectorAll("pre code"));
    expect(codeBlocks).toHaveLength(1);
    expect(codeBlocks[0]?.textContent).toContain("```swift");
    expect(codeBlocks[0]?.textContent).toContain("Regression test:");
    expect(codeBlocks[0]?.textContent).toContain("Related hardening:");
    const paragraphText = Array.from(
      container.querySelectorAll(".transcript-message__paragraph")
    ).map((paragraph) => paragraph.textContent ?? "");
    expect(paragraphText.join("\n")).not.toContain("Regression test:");
  });

  it("copies repaired malformed handoff code without the outer wrapper", async () => {
    const copyText = vi.fn(async () => undefined);

    render(
      <ThreadMarkdown
        desktopApi={{ copyText }}
        text={malformedHandoff}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(`${malformedHandoffBody}\n`);
    });
  });

  it("does not collapse a valid code block followed by a separate language block", () => {
    const markdown = [
      "```",
      "literal nested-looking opener:",
      "```swift",
      "```",
      "",
      "```ts",
      "const answer = 42;",
      "```",
    ].join("\n");

    const { container } = render(<ThreadMarkdown text={markdown} />);

    const codeBlocks = Array.from(container.querySelectorAll("pre code"));
    expect(codeBlocks).toHaveLength(2);
    expect(codeBlocks[0]?.textContent).toContain("```swift");
    expect(codeBlocks[1]?.textContent).toContain("const answer = 42;");
  });

  it("copies fenced code blocks without markdown fences", async () => {
    const copyText = vi.fn(async () => undefined);

    render(
      <ThreadMarkdown
        desktopApi={{ copyText }}
        text={"```ts\nconst answer = 42;\n```"}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith("const answer = 42;\n");
    });
  });

  it("keeps code-block copies plain text even when the rich clipboard bridge exists", async () => {
    const bridgeCopyText = vi.fn(async () => undefined);
    const bridgeCopyRichText = vi.fn(async () => undefined);

    render(
      <ThreadMarkdown
        desktopApi={{ copyText: bridgeCopyText, copyRichText: bridgeCopyRichText }}
        text={"```ts\nconst answer = 42;\n```"}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));

    await waitFor(() => {
      expect(bridgeCopyText).toHaveBeenCalledWith("const answer = 42;\n");
    });
    expect(copyTextWithHtml).not.toHaveBeenCalled();
    expect(bridgeCopyRichText).not.toHaveBeenCalled();
  });

  it("copies inline code without its markdown delimiters", async () => {
    const desktopCopyText = vi.fn(async () => undefined);

    const { container } = render(
      <ThreadMarkdown
        desktopApi={{ copyText: desktopCopyText }}
        text={"Switch to `agent/inline-code-copy` when ready."}
      />
    );

    const inlineCode = container.querySelector(".transcript-message__inline-code");
    expect(inlineCode).toContainElement(
      screen.getByText("agent/inline-code-copy", { selector: "code" })
    );

    // Voice control can use the visible snippet both before and after copying.
    const inlineCopyButton = screen.getByRole("button", { name: "agent/inline-code-copy, copy inline code" });
    expect(inlineCopyButton).not.toHaveAttribute("title");
    expect(inlineCopyButton).toHaveAttribute("data-tooltip", "Copy inline code");
    expect(inlineCopyButton.tagName).toBe("SPAN");
    fireEvent.focus(inlineCopyButton);
    expect(inlineCopyButton).toHaveAttribute("data-focus-origin", "keyboard");
    fireEvent.keyDown(inlineCopyButton, { key: "Enter" });

    await waitFor(() => {
      expect(desktopCopyText).toHaveBeenCalledWith("agent/inline-code-copy");
    });
    expect(inlineCopyButton).toHaveAccessibleName("agent/inline-code-copy, copied to clipboard");
    expect(inlineCopyButton).not.toHaveAttribute("title");
    expect(inlineCopyButton).toHaveAttribute("data-tooltip", "Copied to clipboard");
  });

  it("clears focus on pointer click of inline code and ignores non-collapsed text selections", async () => {
    const desktopCopyText = vi.fn(async () => undefined);

    render(
      <ThreadMarkdown
        desktopApi={{ copyText: desktopCopyText }}
        text={"Inspect `test/transcript-scroll-detach-base` carefully."}
      />,
    );

    const inlineCopyButton = screen.getByRole("button", { name: "test/transcript-scroll-detach-base, copy inline code" });
    const codeNode = screen.getByText("test/transcript-scroll-detach-base", { selector: "code" });

    // A non-collapsed text drag selection across inline code must not trigger click-to-copy.
    const range = document.createRange();
    range.setStart(codeNode.firstChild!, 0);
    range.setEnd(codeNode.firstChild!, 4);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    fireEvent.click(inlineCopyButton, { detail: 1 });
    expect(desktopCopyText).not.toHaveBeenCalled();

    // A normal pointer click copies and immediately blurs so no sticky focus state remains.
    selection?.removeAllRanges();
    fireEvent.pointerDown(inlineCopyButton);
    inlineCopyButton.focus();
    expect(inlineCopyButton).toHaveAttribute("data-focus-origin", "pointer");
    fireEvent.click(inlineCopyButton, { detail: 1 });

    await waitFor(() => {
      expect(desktopCopyText).toHaveBeenCalledWith("test/transcript-scroll-detach-base");
    });
    expect(document.activeElement).not.toBe(inlineCopyButton);
  });

  it("preserves keyboard focus origin after right-click or cancelled touch on copy controls", () => {
    render(
      <ThreadMarkdown
        desktopApi={{ copyText: vi.fn(async () => undefined) }}
        text={"Inspect `test/right-click-focus` carefully."}
      />,
    );

    const inlineCopyButton = screen.getByRole("button", { name: "test/right-click-focus, copy inline code" });

    // Right-clicking an unfocused control must not taint a subsequent Tab focus.
    fireEvent.pointerDown(inlineCopyButton, { button: 2, pointerType: "mouse" });
    inlineCopyButton.focus();
    expect(inlineCopyButton).toHaveAttribute("data-focus-origin", "keyboard");

    // Right-clicking an already keyboard-focused control keeps keyboard focus origin.
    fireEvent.pointerDown(inlineCopyButton, { button: 2, pointerType: "mouse" });
    expect(inlineCopyButton).toHaveAttribute("data-focus-origin", "keyboard");

    // A cancelled touch gesture must clear pointer state before the next Tab focus.
    inlineCopyButton.blur();
    fireEvent.pointerDown(inlineCopyButton, { button: 0, pointerType: "touch" });
    fireEvent.pointerCancel(inlineCopyButton, { pointerType: "touch" });
    inlineCopyButton.focus();
    expect(inlineCopyButton).toHaveAttribute("data-focus-origin", "keyboard");
  });

  it("renders long fenced code blocks without expand controls", () => {
    const lines = Array.from({ length: 21 }, (_, index) => `line ${index + 1}`);

    const { container } = render(
      <ThreadMarkdown text={`\`\`\`txt\n${lines.join("\n")}\n\`\`\``} />
    );

    const codeBlock = container.querySelector("pre.transcript-message__pre");
    expect(codeBlock).toBeInTheDocument();
    expect(codeBlock).toHaveAttribute("aria-label", "Code block");
    expect(codeBlock).toHaveAttribute("tabindex", "0");
    expect(screen.queryByRole("button", { name: /Show full code/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Collapse code/ })).not.toBeInTheDocument();
  });

  it("copies blockquotes without quote markers", async () => {
    const copyText = vi.fn(async () => undefined);

    render(
      <ThreadMarkdown
        desktopApi={{ copyText }}
        text={"> Replay this prompt\n> exactly as written"}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy quote" }));

    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith("Replay this prompt\nexactly as written");
    });
  });

  it("renders long blockquotes without expand controls", () => {
    const quote = Array.from(
      { length: 21 },
      (_, index) => `> quoted line ${index + 1}`
    ).join("\n");

    const { container } = render(<ThreadMarkdown text={quote} />);

    const blockquote = container.querySelector("blockquote.transcript-message__blockquote");
    expect(blockquote).toBeInTheDocument();
    expect(blockquote).toHaveAttribute("aria-label", "Quoted text");
    expect(blockquote).toHaveAttribute("tabindex", "0");
    expect(screen.queryByRole("button", { name: /Show full quote/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Collapse quote/ })).not.toBeInTheDocument();
  });

  it("keeps external Markdown images inert", () => {
    const { container } = render(
      <ThreadMarkdown
        text={"Keep ![Transcript preview](https://example.com/preview.png) inert for now."}
      />
    );

    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain(
      "![Transcript preview](https://example.com/preview.png)"
    );
  });

  it("renders a materialized image where it is placed while keeping missing references and code examples readable", () => {
    const onOpenImage = vi.fn();
    const imagePart = {
      type: "image" as const,
      url: "pwragent-image://file/cached",
      sourceUrl: "file:///tmp/mockup.png",
      alt: "Preview",
    };
    const { container } = render(<ThreadMarkdown
      text={"Here: ![Preview](/tmp/mockup.png)\n\n![Missing](/tmp/missing.png)\n\n`![Example](/tmp/mockup.png)`"}
      imageParts={[imagePart]}
      onOpenImage={onOpenImage}
    />);
    expect(container.textContent).toContain("Here:");
    expect(container.textContent).not.toContain("![Preview]");
    expect(container.textContent).toContain("![Missing](/tmp/missing.png)");
    expect(container.textContent).toContain("![Example](/tmp/mockup.png)");

    const images = container.querySelectorAll("img");
    expect(images).toHaveLength(1);
    expect(images[0].closest("p")?.textContent).toContain("Here:");
    expect(images[0]).toHaveAttribute("alt", "Preview");

    fireEvent.click(screen.getByRole("button", { name: "Expand image Preview" }));
    expect(onOpenImage).toHaveBeenCalledWith(imagePart);
  });

  it.each([
    { destination: "D:/a/PwrAgent/PwrAgent/.local/image-preview-worktree-YER6mT/mockup.png", sourceUrl: "file:///D:/a/PwrAgent/PwrAgent/.local/image-preview-worktree-YER6mT/mockup.png" },
    { destination: String.raw`D:\a\PwrAgent\PwrAgent\.local\image-preview-worktree-YER6mT\mockup.png`, sourceUrl: "file:///D:/a/PwrAgent/PwrAgent/.local/image-preview-worktree-YER6mT/mockup.png" },
    { destination: String.raw`D:\work\_private\mockup.png`, sourceUrl: "file:///D:/work/_private/mockup.png" },
    { destination: String.raw`\\server\share\mockup.png`, sourceUrl: "file://server/share/mockup.png" },
    { destination: String.raw`D:\a\PwrAgent\mockup.png`, sourceUrl: "file:///D:/a/PwrAgent/mockup.png" },
    { destination: "D:%5Ca%5CPwrAgent%5Cmockup.png", sourceUrl: "file:///D:/a/PwrAgent/mockup.png" },
    { destination: "D:/a/PwrAgent/mockup.png", sourceUrl: "file:///D:/a/PwrAgent/mockup.png" },
    { destination: "file:///D:/a/PwrAgent/mockup.png", sourceUrl: "file:///D:/a/PwrAgent/mockup.png" },
    { destination: "file://server/share/mockup.png", sourceUrl: "file://server/share/mockup.png" },
    { destination: "file:///D:/a/mockup%20%2350%25.png", sourceUrl: "file:///D:/a/mockup%20%2350%25.png" },
  ])("hides materialized Windows image markup for $destination", ({ destination, sourceUrl }) => {
    const { container } = render(<ThreadMarkdown
      text={`![Preview](${destination})\n\n![Missing](D:/a/missing.png)\n\n\`![Example](${destination})\``}
      imageParts={[{ type: "image", url: "pwragent-image://file/cached", sourceUrl }]}
    />);
    expect(container.querySelectorAll(".thread-markdown__image-literal")).toHaveLength(1);
    expect(container.querySelector(".thread-markdown__image-literal")?.textContent).toContain("![Missing]");
    expect(container.textContent).toContain("![Example]");
    expect(container.textContent).not.toContain("![Preview]");
  });

  it("renders wide review-style markdown tables with transcript table chrome", () => {
    const { container } = render(
      <ThreadMarkdown text={`## Findings\n\n${sanitizedReviewFindingsTable}`} />
    );

    const tableScroll = container.querySelector<HTMLDivElement>(
      ".thread-markdown__table-scroll"
    );
    const table = container.querySelector<HTMLTableElement>(".thread-markdown__table");

    expect(tableScroll).not.toBeNull();
    expect(table).not.toBeNull();
    expect(tableScroll).toContainElement(table);
    expect(container.querySelectorAll("th.thread-markdown__th")).toHaveLength(5);
    expect(container.querySelectorAll("td.thread-markdown__td")).toHaveLength(25);
    expect(screen.getByRole("columnheader", { name: "Issue" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Fix" })).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "InvoiceDispatcher.scala (line 48)" })
    ).toHaveAttribute(
      "href",
      "file:///Users/ana/signal-shop/src/jvm/shared/public-api/src/main/scala/billing/invoice/InvoiceDispatcher.scala:48"
    );
    expect(container).toHaveTextContent("Retry suppressed");
    expect(container).toHaveTextContent("failure-heavy behavior explicitly");
  });

  it("profiles review findings columns by content shape (tag / label / prose)", () => {
    const { container } = render(
      <ThreadMarkdown text={`## Findings\n\n${sanitizedReviewFindingsTable}`} />
    );

    const headerCellKinds = Array.from(
      container.querySelectorAll<HTMLTableCellElement>("thead th")
    ).map((cell) => cell.getAttribute("data-col-kind"));

    expect(headerCellKinds).toEqual(["tag", "tag", "label", "prose", "prose"]);

    const firstRowCellKinds = Array.from(
      container.querySelectorAll<HTMLTableCellElement>("tbody tr:first-child td")
    ).map((cell) => cell.getAttribute("data-col-kind"));

    expect(firstRowCellKinds).toEqual(["tag", "tag", "label", "prose", "prose"]);
  });

  it("profiles a generic wide table without applying review-findings sizing", () => {
    const { container } = render(
      <ThreadMarkdown
        text={`| Metric | North America | Europe | Asia Pacific |
|---|---|---|---|
| Request fingerprint | \`north-america-invoice-pacing-window-retry-suppressed-001\` | \`europe-invoice-pacing-window-retry-suppressed-002\` | \`asia-pacific-invoice-pacing-window-retry-suppressed-003\` |`}
      />
    );

    const headerCellKinds = Array.from(
      container.querySelectorAll<HTMLTableCellElement>("thead th")
    ).map((cell) => cell.getAttribute("data-col-kind"));

    // Metric column has a single short two-word value -> label.
    // Regional columns hold long unbroken identifiers -> prose.
    expect(headerCellKinds).toEqual(["label", "prose", "prose", "prose"]);
    expect(screen.getByRole("columnheader", { name: "Metric" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "North America" })).toBeInTheDocument();
  });

  it("classifies a compact key/value table as label/label", () => {
    const { container } = render(
      <ThreadMarkdown
        text={`| Key | Value |
|---|---|
| Mode | Shadow |
| Owner | Billing |`}
      />
    );

    const headerCellKinds = Array.from(
      container.querySelectorAll<HTMLTableCellElement>("thead th")
    ).map((cell) => cell.getAttribute("data-col-kind"));

    // 5-7 char values, single word -> label (not tag, since "Shadow"=6 chars > 4)
    expect(headerCellKinds).toEqual(["label", "label"]);
  });

  it("classifies short flag-like columns as tag", () => {
    const { container } = render(
      <ThreadMarkdown
        text={`| OK | Stat | Note |
|---|---|---|
| ✓ | P1 | Critical retry suppression issue blocking the rollout |
| ✗ | P2 | Cross-tenant identity merging detected by snapshot test |
| ✓ | P3 | Sampling key drift across repeat customer requests |`}
      />
    );

    const headerCellKinds = Array.from(
      container.querySelectorAll<HTMLTableCellElement>("thead th")
    ).map((cell) => cell.getAttribute("data-col-kind"));

    // ✓/✗ -> tag, P1/P2/P3 -> tag, long Note prose -> prose
    expect(headerCellKinds).toEqual(["tag", "tag", "prose"]);
  });

  it("preserves GFM column alignments on table header and body cells", () => {
    const { container } = render(
      <ThreadMarkdown
        text={`| Issue | Ref | Run A | Run B |
| --- | :---: | ---: | :--- |
| Check | **Found** | 42 | Left |`}
      />
    );

    const headerCells = Array.from(
      container.querySelectorAll<HTMLTableCellElement>("thead th")
    );
    const bodyCells = Array.from(
      container.querySelectorAll<HTMLTableCellElement>("tbody td")
    );

    expect(headerCells.map((cell) => cell.style.textAlign)).toEqual([
      "",
      "center",
      "right",
      "left",
    ]);
    expect(bodyCells.map((cell) => cell.style.textAlign)).toEqual([
      "",
      "center",
      "right",
      "left",
    ]);
  });

  it("profiles comparison tables with long headers over short body values as prose", () => {
    const { container } = render(
      <ThreadMarkdown
        text={`| Real Issue (Manually Verified at \`d693ea7d7\`) | Historical Codex Built-in Review (Ref) | **Exact \`#4445\` (\`e7d684457\`) — PwrAgent / Codex (\`6:09\`, \`5.95M\` tok, \`$1.22\`)** |
| --- | :---: | :---: |
| **B1 [P1]** Merge review ledger tools | **Found** | **Found** *(P2)* |
| **B2 [P2]** Release ACP review sessions | **Found** | Missed |`}
      />
    );

    const headerCellKinds = Array.from(
      container.querySelectorAll<HTMLTableCellElement>("thead th")
    ).map((cell) => cell.getAttribute("data-col-kind"));

    expect(headerCellKinds).toEqual(["prose", "prose", "prose"]);
  });

  it("tracks horizontal scroll-edge overflow cues on wide tables and keeps keyboard focusability", () => {
    let observerCallback: ResizeObserverCallback | undefined;
    const observedTargets = new Set<Element>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          observerCallback = callback;
        }
        observe(target: Element) {
          observedTargets.add(target);
        }
        unobserve(target: Element) {
          observedTargets.delete(target);
        }
        disconnect() {
          observedTargets.clear();
        }
      },
    );

    try {
      const { container } = render(
        <ThreadMarkdown
          text={`| Metric | North America | Europe | Asia Pacific |
| --- | ---: | ---: | ---: |
| Latency | 12.4ms | 18.2ms | 24.9ms |`}
        />,
      );

      const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
      const scroller = container.querySelector<HTMLDivElement>(".thread-markdown__table-scroll")!;
      const table = container.querySelector<HTMLTableElement>(".thread-markdown__table")!;

      expect(wrap).not.toBeNull();
      expect(scroller).toHaveAttribute("tabindex", "0");
      expect(observedTargets.has(scroller)).toBe(true);
      expect(observedTargets.has(table)).toBe(true);

      // Default jsdom metrics (0 / 0) show no edge fades.
      expect(wrap).not.toHaveAttribute("data-scroll-left");
      expect(wrap).not.toHaveAttribute("data-scroll-right");

      let clientWidth = 400;
      let scrollWidth = 760;
      let scrollLeft = 0;
      Object.defineProperties(scroller, {
        clientWidth: { configurable: true, get: () => clientWidth },
        scrollWidth: { configurable: true, get: () => scrollWidth },
        scrollLeft: {
          configurable: true,
          get: () => scrollLeft,
          set: (value: number) => {
            scrollLeft = value;
          },
        },
      });

      // ResizeObserver notifies initial overflow -> right fade visible only.
      act(() => {
        observerCallback?.(
          [{ target: scroller } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(wrap).not.toHaveAttribute("data-scroll-left");
      expect(wrap).toHaveAttribute("data-scroll-right", "true");

      // Scroll midway -> both edges visible.
      scrollLeft = 180;
      fireEvent.scroll(scroller);
      expect(wrap).toHaveAttribute("data-scroll-left", "true");
      expect(wrap).toHaveAttribute("data-scroll-right", "true");

      // Scroll to right end -> left edge visible only.
      scrollLeft = 360;
      fireEvent.scroll(scroller);
      expect(wrap).toHaveAttribute("data-scroll-left", "true");
      expect(wrap).not.toHaveAttribute("data-scroll-right");

      // Container widens past table -> both fades clear.
      clientWidth = 800;
      scrollLeft = 0;
      act(() => {
        observerCallback?.(
          [{ target: table } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(wrap).not.toHaveAttribute("data-scroll-left");
      expect(wrap).not.toHaveAttribute("data-scroll-right");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("skips layout reads on height-only table resizes and batches reads before writes across multiple tables", () => {
    let observerCallback: ResizeObserverCallback | undefined;
    const observedTargets = new Set<Element>();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: ResizeObserverCallback) {
          observerCallback = callback;
        }
        observe(target: Element) {
          observedTargets.add(target);
        }
        unobserve(target: Element) {
          observedTargets.delete(target);
        }
        disconnect() {
          observedTargets.clear();
        }
      },
    );

    try {
      const { container } = render(
        <ThreadMarkdown
          text={[
            "| A | B | C |",
            "| --- | ---: | ---: |",
            "| 1 | 10 | 20 |",
            "",
            "| X | Y | Z |",
            "| --- | ---: | ---: |",
            "| 2 | 30 | 40 |",
          ].join("\n")}
        />,
      );

      const wraps = Array.from(
        container.querySelectorAll<HTMLDivElement>(".thread-markdown__table-wrap"),
      );
      const scrollers = Array.from(
        container.querySelectorAll<HTMLDivElement>(".thread-markdown__table-scroll"),
      );
      const tables = Array.from(
        container.querySelectorAll<HTMLTableElement>(".thread-markdown__table"),
      );
      expect(wraps).toHaveLength(2);

      const events: Array<"read" | "write"> = [];
      let readCount = 0;

      for (let i = 0; i < scrollers.length; i += 1) {
        const scroller = scrollers[i]!;
        const wrap = wraps[i]!;
        Object.defineProperties(scroller, {
          clientWidth: {
            configurable: true,
            get: () => {
              readCount += 1;
              events.push("read");
              return 300;
            },
          },
          scrollWidth: { configurable: true, get: () => 620 },
          scrollLeft: { configurable: true, get: () => 0 },
        });
        const originalSet = wrap.setAttribute.bind(wrap);
        const originalRemove = wrap.removeAttribute.bind(wrap);
        wrap.setAttribute = (name: string, value: string) => {
          events.push("write");
          originalSet(name, value);
        };
        wrap.removeAttribute = (name: string) => {
          events.push("write");
          originalRemove(name);
        };
      }

      // First batch across both tables: every layout read happens strictly before any attribute write.
      act(() => {
        observerCallback?.(
          [
            {
              target: scrollers[0]!,
              borderBoxSize: [{ inlineSize: 300, blockSize: 120 }],
            },
            {
              target: tables[0]!,
              borderBoxSize: [{ inlineSize: 620, blockSize: 120 }],
            },
            {
              target: scrollers[1]!,
              borderBoxSize: [{ inlineSize: 300, blockSize: 120 }],
            },
            {
              target: tables[1]!,
              borderBoxSize: [{ inlineSize: 620, blockSize: 120 }],
            },
          ] as unknown as ResizeObserverEntry[],
          {} as ResizeObserver,
        );
      });
      expect(wraps[0]).toHaveAttribute("data-scroll-right", "true");
      expect(wraps[1]).toHaveAttribute("data-scroll-right", "true");
      const firstWriteIndex = events.indexOf("write");
      expect(firstWriteIndex).toBeGreaterThan(0);
      expect(events.slice(firstWriteIndex)).not.toContain("read");

      // Height-only deliveries (e.g. streaming rows appended without changing table width) must do zero layout reads.
      const readsBeforeHeightOnly = readCount;
      act(() => {
        observerCallback?.(
          [
            {
              target: tables[0]!,
              borderBoxSize: [{ inlineSize: 620, blockSize: 240 }],
            },
            {
              target: tables[1]!,
              borderBoxSize: [{ inlineSize: 620, blockSize: 360 }],
            },
          ] as unknown as ResizeObserverEntry[],
          {} as ResizeObserver,
        );
      });
      expect(readCount).toBe(readsBeforeHeightOnly);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("skips raw html parsing for oversized html-like messages", () => {
    const oversizedHtml = "<em>safe</em>".repeat(2_000);
    const { container } = render(<ThreadMarkdown text={oversizedHtml} />);

    expect(container.querySelector("em")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<em>safe</em>");
  });

  it("renders Federation references as instance chips without opening external or local-file links", () => {
    const openApplication = vi.fn();
    const { container } = render(<ThreadMarkdown
      desktopApi={{ openApplication }}
      text="Investigate [@DESKTOP-LAB / dev](pwragent://instance/windows-dev)."
    />);
    const chip = container.querySelector(".chip--instance");
    expect(chip).toHaveTextContent("@DESKTOP-LAB / dev");
    expect(chip).toHaveAttribute("title", "@DESKTOP-LAB / dev · windows-dev");
    expect(container.querySelector(".directory-chip")).toBeNull();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(openApplication).not.toHaveBeenCalled();
  });

  it("renders composer directory references as chips", () => {
    (window as unknown as { __pwragentHomeDir?: string }).__pwragentHomeDir =
      "/Users/fixture-user";
    try {
      const { container } = render(
        <ThreadMarkdown
          text={
            "[@agent-kit](~/pwrdrvr/agent-kit) and "
            + "[@PwrAgnt](/Users/fixture-user/pwrdrvr/PwrAgnt) are projects."
          }
        />
      );

      const chips = container.querySelectorAll(".directory-chip");
      expect(chips).toHaveLength(2);
      expect(chips[0]).toHaveTextContent("@agent-kit");
      expect(chips[0]).toHaveAttribute("data-tooltip", "~/pwrdrvr/agent-kit");
      expect(chips[1]).toHaveTextContent("@PwrAgnt");
      expect(
        screen.queryByRole("link", { name: "@agent-kit" })
      ).not.toBeInTheDocument();
    } finally {
      delete (window as unknown as { __pwragentHomeDir?: string })
        .__pwragentHomeDir;
    }
  });

  it("decodes percent-encoded directory reference paths in the chip tooltip", () => {
    (window as unknown as { __pwragentHomeDir?: string }).__pwragentHomeDir =
      "/Users/fixture-user";
    try {
      const { container } = render(
        <ThreadMarkdown text={"[@repo](~/Backup%20%2850%25%20old%29/repo) has it."} />
      );

      const chip = container.querySelector(".directory-chip");
      expect(chip).toHaveTextContent("@repo");
      expect(chip).toHaveAttribute("data-tooltip", "~/Backup (50% old)/repo");
    } finally {
      delete (window as unknown as { __pwragentHomeDir?: string })
        .__pwragentHomeDir;
    }
  });

  it.each([
    ["//server/share/repo", "\\\\server\\share\\repo"],
    ["C:/Projects/repo", "C:\\Projects\\repo"],
    ["//server/share/50% (old)/repo", "\\\\server\\share\\50% (old)\\repo"],
    ["C:/Projects/%5Crepo", "C:\\Projects\\%5Crepo"],
  ])("renders a serialized Windows reference to %s as a local chip", (path, expected) => {
    const { container } = render(
      <ThreadMarkdown text={buildDirectoryReferenceMarkdown({ label: "repo", path })} />,
    );
    const chip = container.querySelector(".directory-chip");
    expect(chip).toHaveTextContent("@repo");
    expect(chip).toHaveAttribute("data-tooltip", expected);
    expect(screen.queryByRole("link", { name: "@repo" })).not.toBeInTheDocument();
  });

  it.each([
    "javascript:alert(1)",
    "javascript:alert(1)#heading",
    "%6Aavascript:alert%281%29",
    "https%3A%2F%2Fexample.test",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "#",
  ])(
    "does not treat an encoded or unsafe URL as a local path or safe link: %s",
    (url) => {
      const { container } = render(<ThreadMarkdown text={`[@repo](${url})`} />);
      expect(container.querySelector(".directory-chip")).toBeNull();
      expect(container.querySelector("a[href]")).toBeNull();
    },
  );

  it("keeps an earlier HTML heading out of a later message's footnote description", () => {
    const { container } = render(
      <>
        <ThreadMarkdown text={'<h2 id="footnote-label">Unrelated heading</h2>'} />
        <ThreadMarkdown text={"A claim[^1].\n\n[^1]: Footnote body."} />
      </>,
    );
    expect(screen.getByRole("heading", { name: "Unrelated heading" }))
      .toHaveAttribute("id", "user-content-footnote-label");

    const reference = container.querySelector("a[data-footnote-ref]");
    const label = container.querySelector("section[data-footnotes] h2[id]");
    expect(reference).toHaveAccessibleDescription("Footnotes");
    expect(document.getElementById(reference?.getAttribute("aria-describedby") ?? "")).toBe(label);
  });

  it("renders GFM footnotes with working same-document links and scrolls inside the current root", () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });

    const markdown = [
      "First claim[^1] and second claim[^named].",
      "",
      "[^1]: First footnote body.",
      "[^named]: Named footnote body.",
    ].join("\n");

    try {
      const { container } = render(
        <div>
          <div data-testid="message-one">
            <ThreadMarkdown allowHtml={false} text={markdown} />
          </div>
          <div data-testid="message-two">
            <ThreadMarkdown text={markdown} />
          </div>
        </div>,
      );

      const messageTwo = screen.getByTestId("message-two");
      const refLink = messageTwo.querySelector<HTMLAnchorElement>("a[data-footnote-ref]");
      expect(refLink).not.toBeNull();
      expect(refLink).toHaveAttribute("href", "#user-content-fn-1");
      expect(refLink).toHaveAttribute("id", "user-content-fnref-1");
      expect(refLink).not.toHaveAttribute("target");
      expect(refLink).not.toHaveAttribute("rel");

      const footnotesSection = messageTwo.querySelector("section[data-footnotes]");
      expect(footnotesSection).not.toBeNull();
      const footnotesHeading = footnotesSection?.querySelector("h2[id].sr-only");
      expect(footnotesHeading).not.toBeNull();
      expect(refLink).toHaveAttribute("aria-describedby", footnotesHeading?.id);
      expect(refLink).toHaveAccessibleDescription("Footnotes");
      expect(document.getElementById(footnotesHeading!.id)).toBe(footnotesHeading);

      const messageOne = screen.getByTestId("message-one");
      const firstRef = messageOne.querySelector("a[data-footnote-ref]");
      const firstLabel = messageOne.querySelector("section[data-footnotes] h2[id]");
      expect(firstRef).toHaveAccessibleDescription("Footnotes");
      expect(document.getElementById(firstRef?.getAttribute("aria-describedby") ?? "")).toBe(firstLabel);

      const targetItem = messageTwo.querySelector<HTMLLIElement>("li#user-content-fn-1");
      expect(targetItem).not.toBeNull();

      const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
      fireEvent(refLink!, clickEvent);
      expect(clickEvent.defaultPrevented).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
      expect(scrollIntoView.mock.contexts[0]).toBe(targetItem);
      expect(document.activeElement).toBe(targetItem);
      expect(targetItem).toHaveAttribute("tabindex", "-1");

      const middleClickEvent = new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 1,
      });
      fireEvent(refLink!, middleClickEvent);
      expect(middleClickEvent.defaultPrevented).toBe(true);

      const rightClickEvent = new MouseEvent("auxclick", {
        bubbles: true,
        cancelable: true,
        button: 2,
      });
      fireEvent(refLink!, rightClickEvent);
      expect(rightClickEvent.defaultPrevented).toBe(false);

      scrollIntoView.mockClear();
      const backref = targetItem?.querySelector<HTMLAnchorElement>("a[data-footnote-backref]");
      expect(backref).not.toBeNull();
      expect(backref).toHaveAttribute("href", "#user-content-fnref-1");
      expect(backref).not.toHaveAttribute("target");

      fireEvent.click(backref!);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView.mock.contexts[0]).toBe(refLink);
      expect(document.activeElement).toBe(refLink);
      expect(targetItem).not.toHaveAttribute("tabindex");

      // Ensure message one's footnote was never scrolled when interacting with message two.
      const messageOneItem = container
        .querySelector('[data-testid="message-one"] li#user-content-fn-1');
      expect(messageOneItem).not.toBe(targetItem);
    } finally {
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
      } else {
        delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
      }
    }
  });

  it("scrolls to GitHub-style heading anchors including punctuation and duplicates without mutating window hash", () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    const originalHash = window.location.hash;
    window.location.hash = "#files/context-key";

    const markdown = [
      "- [C++ & Rust](#c--rust)",
      "- [First Setup](#setup)",
      "- [Second Setup](#setup-1)",
      "",
      "## C++ & Rust!",
      "",
      "## Setup",
      "",
      "## Setup",
    ].join("\n");

    try {
      const { container } = render(<ThreadMarkdown text={markdown} />);
      const headings = Array.from(container.querySelectorAll("h2"));
      expect(headings).toHaveLength(3);

      const cppLink = screen.getByRole("link", { name: "C++ & Rust" });
      expect(cppLink).toHaveAttribute("href", "#c--rust");
      expect(cppLink).not.toHaveAttribute("target");
      fireEvent.click(cppLink);
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(headings[0]);
      expect(document.activeElement).toBe(headings[0]);
      expect(headings[0]).toHaveAttribute("tabindex", "-1");

      fireEvent.click(screen.getByRole("link", { name: "First Setup" }));
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(headings[1]);
      expect(document.activeElement).toBe(headings[1]);
      expect(headings[0]).not.toHaveAttribute("tabindex");

      fireEvent.click(screen.getByRole("link", { name: "Second Setup" }));
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(headings[2]);
      expect(document.activeElement).toBe(headings[2]);
      expect(headings[1]).not.toHaveAttribute("tabindex");

      expect(window.location.hash).toBe("#files/context-key");
    } finally {
      window.location.hash = originalHash;
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
      } else {
        delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
      }
    }
  });

  it("preserves GFM task list classes alongside transcript list classes", () => {
    const { container } = render(
      <ThreadMarkdown
        text={[
          "- [x] Completed task",
          "- [ ] Pending task",
          "  - [x] Nested done",
        ].join("\n")}
      />,
    );

    const taskLists = container.querySelectorAll("ul.transcript-message__list.contains-task-list");
    expect(taskLists).toHaveLength(2);
    const items = container.querySelectorAll("li.task-list-item");
    expect(items).toHaveLength(3);
    const checkboxes = Array.from(
      container.querySelectorAll<HTMLInputElement>('li.task-list-item input[type="checkbox"]'),
    );
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes.map((input) => input.checked)).toEqual([true, false, true]);
    expect(checkboxes.every((input) => input.disabled)).toBe(true);
  });

  it("sets a dynamic --list-gutter for multi-digit ordered lists and leaves single-digit lists on the default", () => {
    const tenItems = Array.from({ length: 10 }, (_, index) => `${index + 1}. Item ${index + 1}`).join("\n");
    const { container } = render(
      <ThreadMarkdown
        text={[
          "1. Single",
          "2. Digit",
          "",
          "---",
          "",
          tenItems,
          "",
          "---",
          "",
          "99. Ninety-nine",
          "100. One hundred",
          "     1. Nested single",
          "     2. Nested two",
        ].join("\n")}
      />,
    );

    const lists = Array.from(container.querySelectorAll<HTMLOListElement>("ol.transcript-message__list"));
    expect(lists).toHaveLength(4);
    expect(lists[0]?.style.getPropertyValue("--list-gutter")).toBe("");
    expect(lists[1]?.style.getPropertyValue("--list-gutter")).toBe("calc(2ch + 1.15em)");
    expect(lists[2]?.style.getPropertyValue("--list-gutter")).toBe("calc(3ch + 1.15em)");
    expect(lists[3]?.style.getPropertyValue("--list-gutter")).toBe("");
  });

  it("scrolls same-document heading anchors inside MarkdownDocumentModal and honors reduced motion", async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });
    window.matchMedia = vi.fn(() => ({
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })) as unknown as typeof window.matchMedia;

    const readMarkdownFile = vi.fn(async (request: { path: string }) => ({
      path: request.path,
      content: [
        "# README",
        "",
        "Jump to [Install Steps](#install-steps).",
        "",
        "## Install Steps",
        "",
        "Run `pnpm install`.",
      ].join("\n"),
    }));

    try {
      render(
        <ThreadMarkdown
          desktopApi={{ readMarkdownFile }}
          text="Open [README.md](/repo/PwrAgent/README.md)."
        />,
      );

      fireEvent.click(screen.getByRole("link", { name: "README.md" }));
      const dialog = await screen.findByRole("dialog", {
        name: "Markdown document: README.md",
      });
      const targetHeading = await within(dialog).findByRole("heading", { name: "Install Steps" });
      const tocLink = within(dialog).getByRole("link", { name: "Install Steps" });

      fireEvent.click(tocLink);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "center" });
      expect(scrollIntoView.mock.contexts[0]).toBe(targetHeading);
    } finally {
      window.matchMedia = originalMatchMedia;
      if (originalScrollIntoView) {
        Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
      } else {
        delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
      }
    }
  });

  it("resolves duplicate heading targets lazily and in linear Set.has lookups", () => {
    const count = 200;
    const root = document.createElement("div");
    const headings: HTMLHeadingElement[] = [];
    for (let index = 0; index < count; index += 1) {
      const heading = document.createElement("h2");
      heading.textContent = "Details";
      root.append(heading);
      headings.push(heading);
    }

    const originalHas = Set.prototype.has;
    let hasCalls = 0;
    Set.prototype.has = function (value: unknown) {
      // Count slug lookups, not Set.has calls inside the DOM selector engine.
      if (typeof value === "string" && /^details(?:-\d+)?$/.test(value)) hasCalls += 1;
      return originalHas.call(this, value);
    };
    try {
      expect(findMarkdownAnchorTarget(root, "#details")).toBe(headings[0]);
      // Early-exits on the first heading instead of slugifying all 200.
      expect(hasCalls).toBeLessThanOrEqual(50);

      hasCalls = 0;
      expect(findMarkdownAnchorTarget(root, `#details-${count - 1}`)).toBe(headings[count - 1]);
      // Pre-fix code performed >20,000 lookups on 200 duplicate headings.
      expect(hasCalls).toBeLessThanOrEqual(count * 4);
    } finally {
      Set.prototype.has = originalHas;
    }
  });
});

describe("ThreadMarkdown document viewer, keyboard", () => {
  const documents: Record<string, string> = {
    "/repo/PwrAgent/AGENTS.md": "# AGENTS\n\nSee [CONTRIBUTING.md](/repo/PwrAgent/CONTRIBUTING.md).",
    "/repo/PwrAgent/CONTRIBUTING.md": "# CONTRIBUTING\n\nOpen a pull request.",
  };
  const readMarkdownFile = vi.fn(async (request: { path: string }) => ({
    path: request.path,
    content: documents[request.path] ?? "",
  }));
  const fileViewerContext = () => ({
    key: "codex:thread-1",
    title: "Files - Thread title",
    threadTitle: "Thread title",
    projectPath: "/repo/PwrAgent",
  });

  async function openViewer() {
    const view = render(
      <ThreadMarkdown
        desktopApi={{ readMarkdownFile }}
        fileViewerContext={fileViewerContext()}
        text={"I updated [AGENTS.md](/repo/PwrAgent/AGENTS.md)."}
      />,
    );
    fireEvent.click(screen.getByRole("link", { name: "AGENTS.md" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Markdown document: AGENTS.md",
    });
    await screen.findByRole("heading", { name: "AGENTS" });
    return { dialog, view };
  }

  it("walks a document opened from inside the viewer, then closes only that one", async () => {
    const { dialog: outer } = await openViewer();
    const link = screen.getByRole("link", { name: "CONTRIBUTING.md" });
    link.focus();
    fireEvent.click(link);
    const inner = await screen.findByRole("dialog", {
      name: "Markdown document: CONTRIBUTING.md",
    });
    await screen.findByRole("heading", { name: "CONTRIBUTING" });
    expect(inner.contains(document.activeElement)).toBe(true);

    // Both viewers used to trap from their own capture listener: the outer one
    // dragged every Tab to its own first control, the inner one dragged it
    // back to its first, and Tab never moved.
    const start = document.activeElement;
    pressTab();
    expect(document.activeElement).not.toBe(start);
    expect(walkTab(60).filter((el) => !inner.contains(el))).toEqual([]);

    // And one Escape closed both.
    pressEscape();
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: "Markdown document: CONTRIBUTING.md" }),
      ).toBeNull();
    });
    expect(outer).toBeInTheDocument();
    expect(document.activeElement).toBe(link);
  });

  it("leaves focus where it is when the transcript re-renders", async () => {
    const { dialog, view } = await openViewer();
    const close = within(dialog).getByRole("button", { name: "Close" });
    act(() => {
      close.focus();
    });
    // A streaming transcript re-renders the message, which hands the viewer a
    // fresh onClose. The viewer's focus effect depended on it, so every
    // re-render sent focus back to the first control.
    await act(async () => {
      view.rerender(
        <ThreadMarkdown
          desktopApi={{ readMarkdownFile }}
          fileViewerContext={fileViewerContext()}
          text={"I updated [AGENTS.md](/repo/PwrAgent/AGENTS.md)."}
        />,
      );
    });
    expect(document.activeElement).toBe(close);
  });
});

describe("ThreadMarkdown sticky headers, pinned first column, and table viewer modal", () => {
  const comparisonMatrixMarkdown = [
    "## 2. Part B: MCP Gateway Comparison Matrix",
    "",
    "| Capability | PwrAgent | t3code | orca | bb |",
    "| --- | --- | --- | --- | --- |",
    "| **Managed External MCP Gateway / Broker** | Full broker with multi-instance forwarding | None | Full host list + relay | None |",
    "| **Transports Supported** | Streamable HTTP, Stdio, Native C IPC | Streamable HTTP | Streamable HTTP, Stdio | Streamable HTTP |",
    "| **Stdio Process Lifecycle** | 1 process per thread x connection | Delegated to CLI | Shared bridge | Delegated |",
    "| **OAuth & Secret Storage** | Encrypted McpCredentialVault | OAuth 2.1 Server | Local file | Env vars |",
  ].join("\n");

  it("auto-pins bold row-title column when overflowing horizontally and lets the operator unpin/repin", () => {
    const { container } = render(<ThreadMarkdown text={comparisonMatrixMarkdown} />);
    const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
    const scroller = container.querySelector<HTMLDivElement>(".thread-markdown__table-scroll")!;
    const table = container.querySelector<HTMLTableElement>(".thread-markdown__table")!;
    const firstHeader = table.querySelector<HTMLTableCellElement>("thead th")!;

    expect(table).toHaveAttribute("data-pin-first-col", "auto");

    let scrollLeft = 0;
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, get: () => 520 },
      scrollWidth: { configurable: true, get: () => 980 },
      scrollLeft: {
        configurable: true,
        get: () => scrollLeft,
        set: (next: number) => {
          scrollLeft = next;
        },
      },
    });
    Object.defineProperty(firstHeader, "offsetWidth", {
      configurable: true,
      get: () => 180,
    });

    fireEvent.scroll(scroller);
    expect(wrap).toHaveAttribute("data-can-scroll-x", "true");
    expect(wrap).toHaveAttribute("data-pinned-col-active", "true");
    expect(wrap).not.toHaveAttribute("data-pinned-col-scrolled");

    scrollLeft = 140;
    fireEvent.scroll(scroller);
    expect(wrap).toHaveAttribute("data-pinned-col-active", "true");
    expect(wrap).toHaveAttribute("data-pinned-col-scrolled", "true");

    const pinButton = screen.getByRole("button", { name: "Unpin first column" });
    expect(pinButton).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(pinButton);

    expect(wrap).not.toHaveAttribute("data-pinned-col-active");
    expect(wrap).not.toHaveAttribute("data-pinned-col-scrolled");
    const repinButton = screen.getByRole("button", { name: "Pin first column" });
    expect(repinButton).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(repinButton);
    expect(wrap).toHaveAttribute("data-pinned-col-active", "true");
    expect(wrap).toHaveAttribute("data-pinned-col-scrolled", "true");
  });

  it("sticks the table header to its vertical scroll ancestor and clears once scrolled past in JS fallback mode", () => {
    vi.stubGlobal("CSS", {
      supports: () => false,
    });
    try {
      let tableTop = 80;
      const tableHeight = 520;
      const headerHeight = 40;

      const { container } = render(
        <div
          className="transcript-list__items"
          style={{ overflowY: "auto", height: "400px" }}
        >
          <ThreadMarkdown text={comparisonMatrixMarkdown} />
        </div>,
      );

      const ancestor = container.querySelector<HTMLDivElement>(".transcript-list__items")!;
      const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
      const table = container.querySelector<HTMLTableElement>(".thread-markdown__table")!;
      const thead = table.querySelector("thead")!;

      ancestor.getBoundingClientRect = () =>
        ({ top: 100, bottom: 500, left: 0, right: 800, width: 800, height: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;
      table.getBoundingClientRect = () =>
        ({ top: tableTop, bottom: tableTop + tableHeight, left: 0, right: 800, width: 800, height: tableHeight, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;
      thead.getBoundingClientRect = () =>
        ({ top: tableTop, bottom: tableTop + headerHeight, left: 0, right: 800, width: 800, height: headerHeight, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;

      // Header scrolled 20px above viewport top -> sticks at +20px.
      fireEvent.scroll(ancestor);
      expect(wrap).toHaveAttribute("data-sticky-mode", "scroll-ancestor");
      expect(wrap).toHaveAttribute("data-sticky-header", "true");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("20px");

      // Table scrolled near bottom: clamps to tableHeight - headerHeight = 480px.
      tableTop = -395;
      fireEvent.scroll(ancestor);
      expect(wrap).toHaveAttribute("data-sticky-header", "true");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("480px");

      // Table scrolled completely above viewport -> clears sticky state.
      tableTop = -600;
      fireEvent.scroll(ancestor);
      expect(wrap).not.toHaveAttribute("data-sticky-header");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("");

      // Scrolled back down so table header is back below viewport top -> clears.
      tableTop = 140;
      fireEvent.scroll(ancestor);
      expect(wrap).not.toHaveAttribute("data-sticky-header");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens the popout table viewer modal with title, row filtering, CSV/Markdown copy, and keyboard focus trap", async () => {
    const copyTextApi = vi.fn(async () => undefined);
    render(
      <ThreadMarkdown
        desktopApi={{ copyText: copyTextApi }}
        text={comparisonMatrixMarkdown}
      />,
    );

    const expandButton = screen.getByRole("button", { name: "Open table viewer" });
    expandButton.focus();
    fireEvent.click(expandButton);

    const dialog = screen.getByRole("dialog", {
      name: "Table viewer: 2. Part B: MCP Gateway Comparison Matrix",
    });
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText("5 cols · 4 rows")).toBeInTheDocument();

    // Inner viewer table uses native 2D sticky mode and does not offer nested popout.
    const innerWrap = dialog.querySelector<HTMLDivElement>(".thread-markdown__table-wrap");
    expect(innerWrap).toHaveAttribute("data-sticky-mode", "native");
    expect(within(dialog).queryByRole("button", { name: "Open table viewer" })).toBeNull();

    // Live multi-token row filtering hides non-matching rows and updates visible row count.
    const filterInput = within(dialog).getByRole("textbox", { name: "Filter table rows" });
    fireEvent.change(filterInput, { target: { value: "stdio ipc" } });
    await waitFor(() => {
      expect(within(dialog).getByText("5 cols · 1 / 4 rows")).toBeInTheDocument();
    });
    const bodyRows = Array.from(dialog.querySelectorAll<HTMLTableRowElement>("tbody > tr"));
    expect(bodyRows.filter((row) => !row.hidden)).toHaveLength(1);
    expect(bodyRows.find((row) => !row.hidden)).toHaveTextContent("Transports Supported");

    // Copy CSV copies header + currently visible filtered rows only.
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy CSV" }));
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(
        "Capability,PwrAgent,t3code,orca,bb\r\nTransports Supported,\"Streamable HTTP, Stdio, Native C IPC\",Streamable HTTP,\"Streamable HTTP, Stdio\",Streamable HTTP",
        expect.anything(),
      );
    });

    // Empty filter state with Show all rows button.
    fireEvent.change(filterInput, { target: { value: "does-not-exist-xyz" } });
    await waitFor(() => {
      expect(within(dialog).getByText("5 cols · 0 / 4 rows")).toBeInTheDocument();
      expect(within(dialog).getByRole("status")).toHaveTextContent("No rows match");
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Show all rows" }));
    await waitFor(() => {
      expect(within(dialog).getByText("5 cols · 4 rows")).toBeInTheDocument();
    });

    // Pin and Wide toggles update aria-pressed and wide-columns class.
    const wideButton = within(dialog).getByRole("button", { name: "Widen columns" });
    expect(wideButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(wideButton);
    expect(dialog.querySelector(".table-viewer-modal__content--wide-columns")).not.toBeNull();

    // Tab stays trapped inside the dialog, and Escape closes and returns focus to opener.
    expect(walkTab(60).filter((el) => !dialog.contains(el))).toEqual([]);
    pressEscape();
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", {
          name: "Table viewer: 2. Part B: MCP Gateway Comparison Matrix",
        }),
      ).toBeNull();
    });
    expect(document.activeElement).toBe(expandButton);
  });

  it("causes zero React re-renders during vertical and horizontal table scrolling", () => {
    let tableTop = 60;
    let scrollLeft = 0;
    let renderCount = 0;

    const { container } = render(
      <Profiler
        id="table-scroll-test"
        onRender={() => {
          renderCount += 1;
        }}
      >
        <div
          className="transcript-list__items"
          style={{ overflowY: "auto", height: "400px" }}
        >
          <ThreadMarkdown text={comparisonMatrixMarkdown} />
        </div>
      </Profiler>,
    );

    const ancestor = container.querySelector<HTMLDivElement>(".transcript-list__items")!;
    const scroller = container.querySelector<HTMLDivElement>(".thread-markdown__table-scroll")!;
    const table = container.querySelector<HTMLTableElement>(".thread-markdown__table")!;
    const thead = table.querySelector("thead")!;
    const firstHeader = table.querySelector<HTMLTableCellElement>("thead th")!;

    ancestor.getBoundingClientRect = () =>
      ({ top: 100, bottom: 500, left: 0, right: 800, width: 800, height: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;
    table.getBoundingClientRect = () =>
      ({ top: tableTop, bottom: tableTop + 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;
    thead.getBoundingClientRect = () =>
      ({ top: tableTop, bottom: tableTop + 40, left: 0, right: 800, width: 800, height: 40, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, get: () => 520 },
      scrollWidth: { configurable: true, get: () => 980 },
      scrollLeft: { configurable: true, get: () => scrollLeft },
    });
    Object.defineProperty(firstHeader, "offsetWidth", {
      configurable: true,
      get: () => 180,
    });

    const rendersAfterMount = renderCount;
    for (let step = 0; step < 25; step += 1) {
      tableTop = 100 - step * 20;
      scrollLeft = step * 18;
      fireEvent.scroll(ancestor);
      fireEvent.scroll(scroller);
    }

    expect(renderCount).toBe(rendersAfterMount);
  });

  it("opens blockquote-nested tables in TableDocumentModal with stripped prefixes, title, filter, and CSV export", async () => {
    const copyTextApi = vi.fn(async () => undefined);
    const quotedTableMarkdown = [
      "> ## Quoted Gateway Matrix",
      ">",
      "> | Capability | Atlas | Beacon |",
      "> | --- | --- | --- |",
      "> | **Managed Broker** | Full multi-instance router | Local proxy |",
      "> | **Secret Vault** | Encrypted local vault | OS keychain |",
    ].join("\n");

    render(
      <ThreadMarkdown
        desktopApi={{ copyText: copyTextApi }}
        text={quotedTableMarkdown}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open table viewer" }));
    const dialog = screen.getByRole("dialog", {
      name: "Table viewer: Quoted Gateway Matrix",
    });
    expect(dialog.querySelector("table")).not.toBeNull();
    expect(within(dialog).getByText("3 cols · 2 rows")).toBeInTheDocument();

    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "Filter table rows" }),
      { target: { value: "keychain" } },
    );
    await waitFor(() => {
      expect(within(dialog).getByText("3 cols · 1 / 2 rows")).toBeInTheDocument();
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Copy CSV" }));
    await waitFor(() => {
      expect(copyTextApi).toHaveBeenCalledWith(
        "Capability,Atlas,Beacon\r\nSecret Vault,Encrypted local vault,OS keychain",
      );
    });

    fireEvent.click(within(dialog).getByRole("button", { name: "Copy Markdown table" }));
    await waitFor(() => {
      expect(copyTextWithHtml).toHaveBeenCalledTimes(1);
    });
    const firstRichCall = copyTextWithHtml.mock.calls[0] as unknown as [
      string,
      string,
    ];
    expect(firstRichCall[0]).toContain("| Capability | Atlas | Beacon |");
    expect(firstRichCall[0]).not.toMatch(/^>/m);
    expect(firstRichCall[1]).toContain("<table");
  });

  it("copies a table from its inline toolbar in one click as Markdown text with a styled HTML table", async () => {
    const copyTextApi = vi.fn(async () => undefined);
    const markdown = [
      "| Item | Qty | Note |",
      "| :--- | ---: | :---: |",
      "| a \\| b | 2 | \"quoted\", comma |",
    ].join("\n");
    render(<ThreadMarkdown desktopApi={{ copyText: copyTextApi }} text={markdown} />);

    const trigger = screen.getByRole("button", { name: "Copy table" });
    expect(trigger).not.toHaveAttribute("aria-haspopup");
    trigger.focus();
    await act(async () => {
      fireEvent.click(trigger);
    });

    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(copyText).not.toHaveBeenCalled();
    expect(copyTextWithHtml).toHaveBeenCalledTimes(1);
    const [plain, html] = copyTextWithHtml.mock.calls[0] as unknown as [string, string];
    expect(plain).toBe(markdown);
    const cell = "border:1px solid #d0d7de;padding:6px 12px;vertical-align:top";
    const header = "background-color:#f6f8fa;color:#1f2328;font-weight:600";
    expect(html).toContain("<table style=\"border-collapse:collapse\" dir=\"ltr\">");
    expect(html).toContain(`<th style="${cell};${header};text-align:left">Item</th>`);
    expect(html).toContain(`<td style="${cell};text-align:left">a | b</td>`);
    expect(html).toContain(`<td style="${cell};text-align:right">2</td>`);
    expect(html).toContain(`<td style="${cell};text-align:center">&quot;quoted&quot;, comma</td>`);
    expect(screen.getByText("Table copied")).toHaveAttribute("role", "status");
    expect(trigger).toHaveAttribute("data-status", "copied");
    expect(document.activeElement).toBe(trigger);
  });

  it("announces each inline table copy through live regions that exist before it", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(<ThreadMarkdown text={"| A | B |\n| --- | --- |\n| 1 | 2 |"} />);
    const status = container.querySelector<HTMLElement>('.thread-markdown__table-copy-status[role="status"]')!;
    const alert = container.querySelector<HTMLElement>('.thread-markdown__table-copy-status[role="alert"]')!;
    expect(status).toHaveTextContent("");
    expect(alert).toHaveTextContent("");

    const trigger = screen.getByRole("button", { name: "Copy table" });
    const copyTable = async () => {
      await act(async () => {
        fireEvent.click(trigger);
      });
    };

    await copyTable();
    expect(status).toHaveTextContent("Table copied");
    // A repeat copy empties the region first, so the same text is a change.
    let emptied = false;
    const observer = new MutationObserver(() => {
      if (status.textContent === "") {
        emptied = true;
      }
    });
    observer.observe(status, { characterData: true, childList: true, subtree: true });
    await copyTable();
    observer.disconnect();
    expect(copyTextWithHtml).toHaveBeenCalledTimes(2);
    expect(status).toHaveTextContent("Table copied");
    expect(emptied).toBe(true);

    copyTextWithHtml.mockRejectedValueOnce(new Error("Clipboard denied"));
    await copyTable();
    expect(alert).toHaveTextContent("Could not copy table");
    expect(status).toHaveTextContent("");
    expect(trigger).toHaveAttribute("data-status", "failed");
    consoleError.mockRestore();
  });

  it("keeps a later table copy's confirmation for its full time when an earlier copy settles first", async () => {
    render(<ThreadMarkdown text={"| A | B |\n| --- | --- |\n| 1 | 2 |"} />);
    const trigger = screen.getByRole("button", { name: "Copy table" });
    const writes: Array<() => void> = [];
    const pendingWrite = () => new Promise<undefined>((resolve) => {
      writes.push(() => resolve(undefined));
    });
    copyTextWithHtml
      .mockImplementationOnce(pendingWrite)
      .mockImplementationOnce(pendingWrite);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => {
        fireEvent.click(trigger);
      });
      await act(async () => {
        fireEvent.click(trigger);
      });
      expect(writes).toHaveLength(2);

      // The first write lands, then the second 1000ms later.
      await act(async () => {
        writes[0]!();
      });
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      await act(async () => {
        writes[1]!();
      });
      expect(trigger).toHaveAttribute("data-status", "copied");

      // Past the first copy's reset time, but inside the second's.
      await act(async () => {
        vi.advanceTimersByTime(500);
      });
      expect(trigger).toHaveAttribute("data-status", "copied");

      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(trigger).toHaveAttribute("data-status", "idle");
    } finally {
      vi.useRealTimers();
    }
  });


  it("copies formula cells as their TeX source in the table viewer's CSV", async () => {
    const copyTextApi = vi.fn(async () => undefined);
    const markdown = [
      "| Formula | Note |",
      "| --- | --- |",
      String.raw`| $x^2$ | Area $\pi r^2$, approx |`,
    ].join("\n");
    render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown desktopApi={{ copyText: copyTextApi }} text={markdown} />
      </MarkdownRenderingOptionsProvider>,
    );
    await waitFor(() => {
      expect(document.querySelectorAll("td .katex")).toHaveLength(2);
    });

    fireEvent.click(screen.getByRole("button", { name: "Open table viewer" }));
    const dialog = screen.getByRole("dialog");
    await waitFor(() => {
      expect(dialog.querySelectorAll("td .katex")).toHaveLength(2);
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy CSV" }));
    await waitFor(() => {
      expect(copyTextApi).toHaveBeenCalledWith(
        String.raw`Formula,Note` + "\r\n" + String.raw`$x^2$,"Area $\pi r^2$, approx"`,
      );
    });
  });

  it("copies formula cells as their TeX source from the inline Copy button", async () => {
    const markdown = [
      "| Formula | Note |",
      "| :---: | --- |",
      String.raw`| $\frac{a}{b}$ | Area $\pi r^2$, approx |`,
    ].join("\n");
    render(
      <MarkdownRenderingOptionsProvider mathEnabled>
        <ThreadMarkdown text={markdown} />
      </MarkdownRenderingOptionsProvider>,
    );
    await waitFor(() => {
      expect(document.querySelectorAll("td .katex")).toHaveLength(2);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy table" }));
    });
    const [plain, html] = copyTextWithHtml.mock.calls[0] as unknown as [string, string];
    expect(plain).toBe(markdown);
    expect(html).toContain(String.raw`$\frac{a}{b}$`);
    expect(html).not.toContain("katex");
  });

  it("withholds data-can-pin-col when the narrow-viewport guard blocks column 0 pinning", () => {
    const { container } = render(<ThreadMarkdown text={comparisonMatrixMarkdown} />);
    const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
    const scroller = container.querySelector<HTMLDivElement>(".thread-markdown__table-scroll")!;
    const firstHeader = container.querySelector<HTMLTableCellElement>(".thread-markdown__th")!;

    let clientWidth = 280;
    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, get: () => clientWidth },
      scrollWidth: { configurable: true, get: () => 960 },
      scrollLeft: { configurable: true, get: () => 80 },
    });
    Object.defineProperty(firstHeader, "offsetWidth", {
      configurable: true,
      get: () => 220,
    });

    // Narrow pane: 280 - 220 = 60px < 120px floor -> overflows horizontally, but
    // pin capability is blocked so the pin button stays hidden.
    fireEvent.scroll(scroller);
    expect(wrap).toHaveAttribute("data-can-scroll-x", "true");
    expect(wrap).not.toHaveAttribute("data-can-pin-col");
    expect(wrap).not.toHaveAttribute("data-pinned-col-active");

    // Widening the pane unlocks pinning and exposes data-can-pin-col.
    clientWidth = 560;
    fireEvent.scroll(scroller);
    expect(wrap).toHaveAttribute("data-can-pin-col", "true");
    expect(wrap).toHaveAttribute("data-pinned-col-active", "true");
  });

  it("re-syncs sticky header offset when content layout shifts without a scroll event", () => {
    const callbacks: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal("CSS", {
      supports: () => false,
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
        constructor(callback: ResizeObserverCallback) {
          this.record = { callback, targets: new Set<Element>() };
          callbacks.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    try {
      let tableTop = 40;
      const { container } = render(
        <div
          className="transcript-list__items"
          style={{ overflowY: "auto", height: "400px" }}
        >
          <div className="transcript-list__content">
            <ThreadMarkdown text={comparisonMatrixMarkdown} />
          </div>
        </div>,
      );

      const ancestor = container.querySelector<HTMLDivElement>(".transcript-list__items")!;
      const contentRoot = container.querySelector<HTMLDivElement>(".transcript-list__content")!;
      const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
      const table = container.querySelector<HTMLTableElement>(".thread-markdown__table")!;
      const thead = table.querySelector("thead")!;

      ancestor.getBoundingClientRect = () =>
        ({ top: 100, bottom: 500, left: 0, right: 800, width: 800, height: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;
      table.getBoundingClientRect = () =>
        ({ top: tableTop, bottom: tableTop + 520, left: 0, right: 800, width: 800, height: 520, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;
      thead.getBoundingClientRect = () =>
        ({ top: tableTop, bottom: tableTop + 40, left: 0, right: 800, width: 800, height: 40, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;

      const stickyObserver = callbacks.find(
        (entry) => entry.targets.has(contentRoot) && entry.targets.has(wrap),
      );
      expect(stickyObserver).toBeDefined();

      // Simulate an expanded work-phase group shifting the table up without
      // scrolling or resizing the viewport itself.
      act(() => {
        stickyObserver!.callback(
          [{ target: contentRoot } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(wrap).toHaveAttribute("data-sticky-header", "true");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("60px");

      // Collapsing content above pushes the table back below the viewport top.
      tableTop = 140;
      act(() => {
        stickyObserver!.callback(
          [{ target: contentRoot } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(wrap).not.toHaveAttribute("data-sticky-header");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("arms CSS view-timeline sticky geometry without writing --table-sticky-y during scroll when supported", () => {
    const callbacks: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal("CSS", {
      supports: (property: string, value?: string) =>
        (property === "animation-timeline" && value === "view()")
        || (property === "view-timeline-name" && value === "--table-sticky-y")
        || (property === "animation-range" && value === "exit-crossing 0px exit-crossing 1px"),
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
        constructor(callback: ResizeObserverCallback) {
          this.record = { callback, targets: new Set<Element>() };
          callbacks.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    try {
      let tableTop = 60;
      let tableHeight = 520;
      const headerHeight = 40;
      let renderCount = 0;

      const { container } = render(
        <Profiler
          id="table-view-timeline-test"
          onRender={() => {
            renderCount += 1;
          }}
        >
          <div
            className="transcript-list__items"
            style={{ overflowY: "auto", height: "400px" }}
          >
            <div className="transcript-list__content">
              <div className="transcript-work-phase-group" data-expanded="true">
                <ThreadMarkdown text={comparisonMatrixMarkdown} />
              </div>
            </div>
          </div>
        </Profiler>,
      );

      const ancestor = container.querySelector<HTMLDivElement>(".transcript-list__items")!;
      const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
      const table = container.querySelector<HTMLTableElement>(".thread-markdown__table")!;
      const thead = table.querySelector("thead")!;

      ancestor.getBoundingClientRect = () =>
        ({ top: 100, bottom: 500, left: 0, right: 800, width: 800, height: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;
      wrap.getBoundingClientRect = () =>
        ({ top: tableTop - 1, bottom: tableTop + tableHeight + 1, left: 0, right: 800, width: 800, height: tableHeight + 2, x: 0, y: tableTop - 1, toJSON: () => ({}) }) as DOMRect;
      table.getBoundingClientRect = () =>
        ({ top: tableTop, bottom: tableTop + tableHeight, left: 0, right: 800, width: 800, height: tableHeight, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;
      thead.getBoundingClientRect = () =>
        ({ top: tableTop, bottom: tableTop + headerHeight, left: 0, right: 800, width: 800, height: headerHeight, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;

      const stickyObserver = callbacks.find((entry) => entry.targets.has(wrap));
      expect(stickyObserver).toBeDefined();

      // ResizeObserver arms the compositor timeline variables (with 28px expanded
      // work-phase top inset) and sets data-sticky-header without --table-sticky-y.
      act(() => {
        stickyObserver!.callback(
          [{ target: wrap } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(wrap).toHaveAttribute("data-sticky-timeline", "true");
      expect(wrap).toHaveAttribute("data-sticky-header", "true");
      expect(wrap.style.getPropertyValue("--table-sticky-start-offset")).toBe("1px");
      expect(wrap.style.getPropertyValue("--table-sticky-max-y")).toBe("480px");
      expect(wrap.style.getPropertyValue("--table-sticky-top-inset")).toBe("28px");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("");

      // Scrolling across the table never writes --table-sticky-y and causes zero
      // React re-renders, while still clearing data-sticky-header once scrolled past.
      const rendersAfterArm = renderCount;
      for (const nextTop of [40, -100, -280, -350]) {
        tableTop = nextTop;
        fireEvent.scroll(ancestor);
        expect(wrap).toHaveAttribute("data-sticky-header", "true");
        expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("");
      }
      tableTop = -600;
      fireEvent.scroll(ancestor);
      expect(wrap).not.toHaveAttribute("data-sticky-header");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("");
      expect(renderCount).toBe(rendersAfterArm);

      // Streaming row growth updates --table-sticky-max-y on ResizeObserver.
      tableTop = 40;
      tableHeight = 680;
      act(() => {
        stickyObserver!.callback(
          [{ target: wrap } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(wrap.style.getPropertyValue("--table-sticky-max-y")).toBe("640px");
      expect(wrap.style.getPropertyValue("--table-sticky-y")).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Oracle: expanded work-phase, activity, and detail headers pin at the
  // scroller's content edge (below its top padding), one 28px step apart, and a
  // table header inside them pins under the innermost. Its top inset is the
  // scroller's padding plus one step per pinned header, or 0 with none pinned.
  // Measured in Chromium with app.css: the group pins at 12px, the activity at
  // 40px, so a table inset of 2 × 28 = 56px sat 12px inside the activity band.
  // A warning activity pins neither its own header nor its detail rows.
  type PinNode = { kind: "group" | "activity" | "warning" | "detail"; expanded: boolean };
  const pinNestings: Array<{ name: string; path: PinNode[]; pinned: number }> = [
    { name: "no transcript headers", path: [], pinned: 0 },
    { name: "an expanded work phase", path: [{ kind: "group", expanded: true }], pinned: 1 },
    {
      name: "a work phase and an activity",
      path: [{ kind: "group", expanded: true }, { kind: "activity", expanded: true }],
      pinned: 2,
    },
    {
      name: "a work phase, an activity, and a detail",
      path: [
        { kind: "group", expanded: true },
        { kind: "activity", expanded: true },
        { kind: "detail", expanded: true },
      ],
      pinned: 3,
    },
    {
      name: "a collapsed activity",
      path: [{ kind: "activity", expanded: false }],
      pinned: 0,
    },
    {
      name: "a detail inside a warning activity",
      path: [{ kind: "warning", expanded: true }, { kind: "detail", expanded: true }],
      pinned: 0,
    },
  ];

  it.each(pinNestings)(
    "pins a table header under the innermost pinned transcript header: $name",
    ({ path, pinned }) => {
      const scrollerPaddingTop = 12;
      vi.stubGlobal("CSS", {
        supports: (property: string, value?: string) =>
          (property === "animation-timeline" && value === "view()")
          || (property === "view-timeline-name" && value === "--table-sticky-y")
          || (property === "animation-range" && value === "exit-crossing 0px exit-crossing 1px"),
      });
      const callbacks: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
      vi.stubGlobal(
        "ResizeObserver",
        class {
          private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
          constructor(callback: ResizeObserverCallback) {
            this.record = { callback, targets: new Set<Element>() };
            callbacks.push(this.record);
          }
          observe(target: Element) {
            this.record.targets.add(target);
          }
          unobserve(target: Element) {
            this.record.targets.delete(target);
          }
          disconnect() {
            this.record.targets.clear();
          }
        },
      );

      try {
        const className = (node: PinNode) =>
          node.kind === "group"
            ? "transcript-work-phase-group"
            : node.kind === "detail"
              ? "transcript-activity__detail"
              : node.kind === "warning"
                ? "transcript-activity transcript-activity--warning"
                : "transcript-activity";
        const tree = path.reduceRight<ReactNode>(
          (child, node) => (
            <div className={className(node)} data-expanded={node.expanded ? "true" : "false"}>
              {child}
            </div>
          ),
          <ThreadMarkdown text={comparisonMatrixMarkdown} />,
        );
        const { container } = render(
          <div
            className="transcript-list__items"
            style={{ overflowY: "auto", height: "400px", paddingTop: `${scrollerPaddingTop}px` }}
          >
            <div className="transcript-list__content">{tree}</div>
          </div>,
        );

        const ancestor = container.querySelector<HTMLDivElement>(".transcript-list__items")!;
        const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
        const table = container.querySelector<HTMLTableElement>(".thread-markdown__table")!;
        const thead = table.querySelector("thead")!;
        const tableTop = 60;
        ancestor.getBoundingClientRect = () =>
          ({ top: 100, bottom: 500, left: 0, right: 800, width: 800, height: 400, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect;
        wrap.getBoundingClientRect = () =>
          ({ top: tableTop - 1, bottom: tableTop + 521, left: 0, right: 800, width: 800, height: 522, x: 0, y: tableTop - 1, toJSON: () => ({}) }) as DOMRect;
        table.getBoundingClientRect = () =>
          ({ top: tableTop, bottom: tableTop + 520, left: 0, right: 800, width: 800, height: 520, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;
        thead.getBoundingClientRect = () =>
          ({ top: tableTop, bottom: tableTop + 40, left: 0, right: 800, width: 800, height: 40, x: 0, y: tableTop, toJSON: () => ({}) }) as DOMRect;

        const stickyObserver = callbacks.find((entry) => entry.targets.has(wrap));
        expect(stickyObserver).toBeDefined();
        act(() => {
          stickyObserver!.callback(
            [{ target: wrap } as unknown as ResizeObserverEntry],
            {} as ResizeObserver,
          );
        });

        const expectedInset = pinned > 0 ? scrollerPaddingTop + pinned * 28 : 0;
        expect(wrap.style.getPropertyValue("--table-sticky-top-inset")).toBe(`${expectedInset}px`);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("handles IntersectionObserver exit+enter batches without W->R thrash, non-scrollable ancestors, tHead removal, and work-phase inset changes", () => {
    const ioRecords: Array<{ callback: IntersectionObserverCallback; targets: Set<Element> }> = [];
    const roRecords: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal("CSS", {
      supports: (property: string, value?: string) =>
        (property === "animation-timeline" && value === "view()")
        || (property === "view-timeline-name" && value === "--table-sticky-y")
        || (property === "animation-range" && value === "exit-crossing 0px exit-crossing 1px"),
    });
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        private readonly record: { callback: IntersectionObserverCallback; targets: Set<Element> };
        constructor(callback: IntersectionObserverCallback) {
          this.record = { callback, targets: new Set<Element>() };
          ioRecords.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
        constructor(callback: ResizeObserverCallback) {
          this.record = { callback, targets: new Set<Element>() };
          roRecords.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    try {
      let scrollable = true;
      const trace: Array<"R" | "W"> = [];
      let recording = false;

      const { container } = render(
        <div className="transcript-list__items" style={{ overflowY: "auto", height: "400px" }}>
          <div className="transcript-list__content">
            <div className="transcript-work-phase-group" data-expanded="false">
              <ThreadMarkdown text={comparisonMatrixMarkdown} />
            </div>
            <ThreadMarkdown text={comparisonMatrixMarkdown} />
          </div>
        </div>,
      );

      const ancestor = container.querySelector<HTMLDivElement>(".transcript-list__items")!;
      const group = container.querySelector<HTMLDivElement>(".transcript-work-phase-group")!;
      const wraps = Array.from(container.querySelectorAll<HTMLDivElement>(".thread-markdown__table-wrap"));
      expect(wraps).toHaveLength(2);

      Object.defineProperties(ancestor, {
        clientHeight: { configurable: true, get: () => 400 },
        scrollHeight: { configurable: true, get: () => (scrollable ? 2000 : 400) },
      });
      ancestor.getBoundingClientRect = () => {
        if (recording) trace.push("R");
        return { top: 100, bottom: 500, left: 0, right: 800, width: 800, height: 400, x: 0, y: 100, toJSON: () => ({}) } as DOMRect;
      };

      for (const wrap of wraps) {
        const origSetAttr = wrap.setAttribute.bind(wrap);
        const origRemoveAttr = wrap.removeAttribute.bind(wrap);
        const origSetProp = wrap.style.setProperty.bind(wrap.style);
        const origRemoveProp = wrap.style.removeProperty.bind(wrap.style);
        wrap.setAttribute = (name: string, value: string) => {
          if (recording) trace.push("W");
          return origSetAttr(name, value);
        };
        wrap.removeAttribute = (name: string) => {
          if (recording) trace.push("W");
          return origRemoveAttr(name);
        };
        wrap.style.setProperty = (name: string, value: string | null) => {
          if (recording) trace.push("W");
          return origSetProp(name, value);
        };
        wrap.style.removeProperty = (name: string) => {
          if (recording) trace.push("W");
          return origRemoveProp(name);
        };
        const table = wrap.querySelector<HTMLTableElement>("table")!;
        const thead = table.querySelector("thead")!;
        wrap.getBoundingClientRect = () => {
          if (recording) trace.push("R");
          return { top: 59, bottom: 581, left: 0, right: 800, width: 800, height: 522, x: 0, y: 59, toJSON: () => ({}) } as DOMRect;
        };
        table.getBoundingClientRect = () => {
          if (recording) trace.push("R");
          return { top: 60, bottom: 580, left: 0, right: 800, width: 800, height: 520, x: 0, y: 60, toJSON: () => ({}) } as DOMRect;
        };
        thead.getBoundingClientRect = () => {
          if (recording) trace.push("R");
          return { top: 60, bottom: 100, left: 0, right: 800, width: 800, height: 40, x: 0, y: 60, toJSON: () => ({}) } as DOMRect;
        };
      }

      const io = ioRecords[0]!;
      const stickyRo = roRecords.find((entry) => entry.targets.has(ancestor))!;
      expect(io).toBeDefined();
      expect(stickyRo).toBeDefined();

      // Counterexample 1a: genuine mixed exit+enter IO batch where an armed table
      // (wraps[0]) exits while another table (wraps[1]) enters must keep all reads
      // strictly before all attribute/style writes (zero W->R layout thrash).
      act(() => {
        io.callback(
          [{ isIntersecting: true, target: wraps[0]! } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(wraps[0]).toHaveAttribute("data-sticky-timeline", "true");
      trace.length = 0;
      recording = true;
      act(() => {
        io.callback(
          [
            { isIntersecting: false, target: wraps[0]! } as unknown as IntersectionObserverEntry,
            { isIntersecting: true, target: wraps[1]! } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      recording = false;
      const mixedFirstWrite = trace.indexOf("W");
      const mixedLastRead = trace.lastIndexOf("R");
      expect(mixedFirstWrite).toBeGreaterThan(-1);
      expect(mixedLastRead).toBeLessThan(mixedFirstWrite);
      expect(wraps[0]).not.toHaveAttribute("data-sticky-timeline");
      expect(wraps[0]!.style.getPropertyValue("--table-sticky-max-y")).toBe("");
      expect(wraps[1]).toHaveAttribute("data-sticky-timeline", "true");

      // Counterexample 1b: duplicate [exit, enter] for the same table in one IO
      // batch folds to the final state without W->R thrash or clearing the wrap.
      trace.length = 0;
      recording = true;
      act(() => {
        io.callback(
          [
            { isIntersecting: false, target: wraps[1]! } as unknown as IntersectionObserverEntry,
            { isIntersecting: true, target: wraps[1]! } as unknown as IntersectionObserverEntry,
            { isIntersecting: true, target: wraps[0]! } as unknown as IntersectionObserverEntry,
          ],
          {} as IntersectionObserver,
        );
      });
      recording = false;
      const foldFirstWrite = trace.indexOf("W");
      const foldLastRead = trace.lastIndexOf("R");
      expect(foldFirstWrite).toBeGreaterThan(-1);
      expect(foldLastRead).toBeLessThan(foldFirstWrite);
      expect(wraps[0]).toHaveAttribute("data-sticky-timeline", "true");
      expect(wraps[1]).toHaveAttribute("data-sticky-timeline", "true");

      // Counterexample 2 + subset canScrollY flip: when a subset sync (per-table
      // ResizeObserver or IO enter) observes scrollability flipping, it widens
      // to all visible tables so previously visible tables are never stranded.
      scrollable = false;
      act(() => {
        stickyRo.callback(
          [{ target: wraps[1]! } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(wraps[0]).not.toHaveAttribute("data-sticky-timeline");
      expect(wraps[0]).not.toHaveAttribute("data-sticky-header");
      expect(wraps[1]).not.toHaveAttribute("data-sticky-timeline");

      // Re-enter wraps[1] after the container becomes scrollable again: the subset
      // IO sync must widen and re-arm previously visible wraps[0] too.
      act(() => {
        io.callback(
          [{ isIntersecting: false, target: wraps[1]! } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      scrollable = true;
      act(() => {
        io.callback(
          [{ isIntersecting: true, target: wraps[1]! } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(wraps[0]).toHaveAttribute("data-sticky-timeline", "true");
      expect(wraps[0]!.style.getPropertyValue("--table-sticky-top-inset")).toBe("0px");
      expect(wraps[1]).toHaveAttribute("data-sticky-timeline", "true");

      // Counterexample 4: toggling an enclosing work-phase disclosure updates
      // --table-sticky-top-inset on scroll even without a contentRoot resize.
      group.setAttribute("data-expanded", "true");
      fireEvent.scroll(ancestor);
      expect(wraps[0]!.style.getPropertyValue("--table-sticky-top-inset")).toBe("28px");

      // Counterexample 3: removing thead while visible disarms data-sticky-timeline
      // and clears custom properties on scroll instead of leaving stale timeline vars.
      wraps[1]!.querySelector("thead")?.remove();
      fireEvent.scroll(ancestor);
      expect(wraps[1]).not.toHaveAttribute("data-sticky-timeline");
      expect(wraps[1]).not.toHaveAttribute("data-sticky-header");
      expect(wraps[1]!.style.getPropertyValue("--table-sticky-max-y")).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps scroll and streaming content-resize layout reads O(visible) with zero style writes in view-timeline mode", () => {
    const ioRecords: Array<{ callback: IntersectionObserverCallback; targets: Set<Element> }> = [];
    const roRecords: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal("CSS", {
      supports: (property: string, value?: string) =>
        (property === "animation-timeline" && value === "view()")
        || (property === "view-timeline-name" && value === "--table-sticky-y")
        || (property === "animation-range" && value === "exit-crossing 0px exit-crossing 1px"),
    });
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        private readonly record: { callback: IntersectionObserverCallback; targets: Set<Element> };
        constructor(callback: IntersectionObserverCallback) {
          this.record = { callback, targets: new Set<Element>() };
          ioRecords.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
        constructor(callback: ResizeObserverCallback) {
          this.record = { callback, targets: new Set<Element>() };
          roRecords.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    try {
      const { container } = render(
        <div className="transcript-list__items" style={{ overflowY: "auto", height: "500px" }}>
          <div className="transcript-list__content">
            {Array.from({ length: 12 }, (_, index) => (
              <div key={index}>
                <ThreadMarkdown text={comparisonMatrixMarkdown} />
              </div>
            ))}
          </div>
        </div>,
      );

      const ancestor = container.querySelector<HTMLDivElement>(".transcript-list__items")!;
      const contentRoot = container.querySelector<HTMLDivElement>(".transcript-list__content")!;
      const wraps = Array.from(container.querySelectorAll<HTMLDivElement>(".thread-markdown__table-wrap"));
      const io = ioRecords[0]!;
      const stickyRo = roRecords.find((entry) => entry.targets.has(ancestor))!;

      let gcrReads = 0;
      let styleWrites = 0;
      Object.defineProperties(ancestor, {
        clientHeight: { configurable: true, get: () => 500 },
        scrollHeight: { configurable: true, get: () => 5000 },
      });
      ancestor.getBoundingClientRect = () => {
        gcrReads += 1;
        return { top: 0, bottom: 500, left: 0, right: 800, width: 800, height: 500, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      };

      wraps.forEach((wrap, index) => {
        const origSetProp = wrap.style.setProperty.bind(wrap.style);
        wrap.style.setProperty = (name: string, value: string | null) => {
          styleWrites += 1;
          return origSetProp(name, value);
        };
        const table = wrap.querySelector<HTMLTableElement>("table")!;
        const thead = table.querySelector("thead")!;
        const top = index < 2 ? -60 + index * 260 : 1200 + index * 300;
        wrap.getBoundingClientRect = () => {
          gcrReads += 1;
          return { top: top - 1, bottom: top + 401, left: 0, right: 800, width: 800, height: 402, x: 0, y: top - 1, toJSON: () => ({}) } as DOMRect;
        };
        table.getBoundingClientRect = () => {
          gcrReads += 1;
          return { top, bottom: top + 400, left: 0, right: 800, width: 800, height: 400, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
        };
        thead.getBoundingClientRect = () => {
          gcrReads += 1;
          return { top, bottom: top + 40, left: 0, right: 800, width: 800, height: 40, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
        };
      });

      // Mark only 2 of 12 tables visible in the viewport.
      act(() => {
        io.callback(
          wraps.map((wrap, index) => ({
            isIntersecting: index < 2,
            target: wrap,
          }) as unknown as IntersectionObserverEntry),
          {} as IntersectionObserver,
        );
      });

      // 20 scroll ticks: at most (1 ancestor + 2 visible tables) = 3 reads/tick
      // and 0 CSS custom property writes (pre-fix read thead every tick = 5 reads/tick).
      gcrReads = 0;
      styleWrites = 0;
      for (let tick = 0; tick < 20; tick += 1) {
        fireEvent.scroll(ancestor);
      }
      expect(gcrReads).toBeLessThanOrEqual(60);
      expect(styleWrites).toBe(0);

      // 20 streaming prose contentRoot resizes: at most 3 reads/chunk and 0 style
      // writes (pre-fix re-measured wrap + thead + table for all visible tables = 7 reads/chunk).
      gcrReads = 0;
      styleWrites = 0;
      for (let chunk = 0; chunk < 20; chunk += 1) {
        act(() => {
          stickyRo.callback(
            [{ target: contentRoot } as unknown as ResizeObserverEntry],
            {} as ResizeObserver,
          );
        });
      }
      expect(gcrReads).toBeLessThanOrEqual(60);
      expect(styleWrites).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refreshes table timeline geometry on resize even when table wrap is scrollAncestor.firstElementChild", () => {
    const ioRecords: Array<{ callback: IntersectionObserverCallback; targets: Set<Element> }> = [];
    const roRecords: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = [];
    vi.stubGlobal("CSS", {
      supports: (property: string, value?: string) =>
        (property === "animation-timeline" && value === "view()")
        || (property === "view-timeline-name" && value === "--table-sticky-y")
        || (property === "animation-range" && value === "exit-crossing 0px exit-crossing 1px"),
    });
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        private readonly record: { callback: IntersectionObserverCallback; targets: Set<Element> };
        constructor(callback: IntersectionObserverCallback) {
          this.record = { callback, targets: new Set<Element>() };
          ioRecords.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly record: { callback: ResizeObserverCallback; targets: Set<Element> };
        constructor(callback: ResizeObserverCallback) {
          this.record = { callback, targets: new Set<Element>() };
          roRecords.push(this.record);
        }
        observe(target: Element) {
          this.record.targets.add(target);
        }
        unobserve(target: Element) {
          this.record.targets.delete(target);
        }
        disconnect() {
          this.record.targets.clear();
        }
      },
    );

    try {
      let tableHeight = 400;
      const { container } = render(
        <div className="file-preview__body" style={{ overflowY: "auto", height: "300px" }}>
          <TableScrollContainer stickyHeader="scroll-ancestor">
            <table className="thread-markdown__table">
              <thead className="thread-markdown__thead">
                <tr className="thread-markdown__tr">
                  <th className="thread-markdown__th">Key</th>
                  <th className="thread-markdown__th">Value</th>
                </tr>
              </thead>
              <tbody className="thread-markdown__tbody">
                <tr className="thread-markdown__tr">
                  <td className="thread-markdown__td">A</td>
                  <td className="thread-markdown__td">1</td>
                </tr>
              </tbody>
            </table>
          </TableScrollContainer>
        </div>,
      );

      const ancestor = container.querySelector<HTMLDivElement>(".file-preview__body")!;
      const frame = container.querySelector<HTMLDivElement>(".thread-markdown__table-frame")!;
      const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
      const table = wrap.querySelector<HTMLTableElement>("table")!;
      const thead = table.querySelector("thead")!;
      expect(ancestor.firstElementChild).toBe(frame);

      Object.defineProperties(ancestor, {
        clientHeight: { configurable: true, get: () => 300 },
        scrollHeight: { configurable: true, get: () => 1200 },
      });
      ancestor.getBoundingClientRect = () =>
        ({ top: 0, bottom: 300, left: 0, right: 600, width: 600, height: 300, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      wrap.getBoundingClientRect = () =>
        ({ top: -1, bottom: tableHeight + 1, left: 0, right: 600, width: 600, height: tableHeight + 2, x: 0, y: -1, toJSON: () => ({}) }) as DOMRect;
      table.getBoundingClientRect = () =>
        ({ top: 0, bottom: tableHeight, left: 0, right: 600, width: 600, height: tableHeight, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      thead.getBoundingClientRect = () =>
        ({ top: 0, bottom: 40, left: 0, right: 600, width: 600, height: 40, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

      const io = ioRecords[0]!;
      const stickyRo = roRecords.find((entry) => entry.targets.has(ancestor))!;
      act(() => {
        io.callback(
          [{ isIntersecting: true, target: wrap } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(wrap.style.getPropertyValue("--table-sticky-max-y")).toBe("360px");

      // Resizing the table wrap alongside observedContentRoot must refresh --table-sticky-max-y.
      tableHeight = 640;
      act(() => {
        stickyRo.callback(
          [
            { target: frame } as unknown as ResizeObserverEntry,
            { target: wrap } as unknown as ResizeObserverEntry,
          ],
          {} as ResizeObserver,
        );
      });
      expect(wrap.style.getPropertyValue("--table-sticky-max-y")).toBe("600px");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders a syntax-highlighted code block header with language label, wrap toggle, and copy", async () => {
    const copyText = vi.fn(async () => undefined);
    const code = [
      "export function add(a: number, b: number): number {",
      "  return a + b;",
      "}",
    ].join("\n");

    const { container } = render(
      <ThreadMarkdown
        desktopApi={{ copyText }}
        text={`\`\`\`ts\n${code}\n\`\`\``}
      />,
    );

    const codeblock = container.querySelector<HTMLDivElement>(".transcript-codeblock");
    expect(codeblock).not.toBeNull();
    expect(codeblock).toHaveAttribute("data-language", "typescript");
    expect(codeblock).toHaveAttribute("data-wrap", "true");
    expect(container.querySelector(".transcript-codeblock__lang")).toHaveTextContent("typescript");

    const wrapButton = screen.getByRole("button", { name: "Disable line wrap" });
    expect(wrapButton).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(wrapButton);
    expect(codeblock).toHaveAttribute("data-wrap", "false");
    expect(screen.getByRole("button", { name: "Wrap lines" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    await waitFor(() => {
      const styledToken = container.querySelector<HTMLSpanElement>(
        ".transcript-message__pre code span[style]",
      );
      expect(styledToken).not.toBeNull();
      expect(styledToken!.style.color).toMatch(/^var\(--syntax-/);
    });

    expect(container.querySelector(".transcript-message__pre code")?.textContent).toBe(`${code}\n`);

    fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith(`${code}\n`);
    });
  });

  it("defers streaming code-block highlighting and avoids caching intermediate prefixes", async () => {
    const prefix1 = "const streamAlpha_1 = 1;";
    const prefix2 = "const streamAlpha_1 = 1;\nconst streamBeta_2 = 2;";
    const finalCode = "const streamAlpha_1 = 1;\nconst streamBeta_2 = 2;\nexport const done = true;";

    const { container, rerender } = render(
      <ThreadMarkdown text={`\`\`\`ts\n${prefix1}\n\`\`\``} />,
    );
    rerender(<ThreadMarkdown text={`\`\`\`ts\n${prefix2}\n\`\`\``} />);
    rerender(<ThreadMarkdown text={`\`\`\`ts\n${finalCode}\n\`\`\``} />);

    // Intermediate mutated prefixes must not be synchronously cached during streaming.
    expect(getCachedSyntaxHighlight(`${prefix2}\n`, "typescript")).toBeUndefined();

    // After the stream debounce settles, the final block highlights cleanly without polluting the cache.
    await waitFor(() => {
      const styledToken = container.querySelector<HTMLSpanElement>(
        ".transcript-message__pre code span[style]",
      );
      expect(styledToken).not.toBeNull();
    });
    expect(getCachedSyntaxHighlight(`${prefix2}\n`, "typescript")).toBeUndefined();
    expect(getCachedSyntaxHighlight(`${finalCode}\n`, "typescript")).toBeUndefined();
  });

  it("applies RTL/auto block directionality to Arabic and Hebrew prose while keeping code LTR-isolated", () => {
    const markdown = [
      "# عنوان رئيسي",
      "",
      "## כותרת משנית",
      "",
      "استخدم الأمر `pnpm lint:oxlint` للتحقق من القواعد.[^1]",
      "",
      "`npm test` يفشل عند تشغيل الاختبار.",
      "",
      "> هذا اقتباس عربي طويل",
      ">",
      "> مع فقرة ثانية",
      "",
      "- عنصر أول",
      "- عنصر ثاني",
      "",
      "1. שלב ראשון",
      "2. שלב שני",
      "",
      "- [x] مهمة مكتملة",
      "- [ ] مهمة قيد التنفيذ",
      "",
      "| المعرّف | الحالة | الوصف |",
      "| --- | --- | --- |",
      "| 1 | جاهز | نص عربي مع `code()` |",
      "",
      "| Script | Sample |",
      "| --- | --- |",
      "| Arabic | مرحبا بالعالم |",
      "| Hebrew | שלום עולם |",
      "| CJK | 日本語のテキスト |",
      "",
      "```ts",
      "const value = 42;",
      "```",
      "",
      "[^1]: نص الحاشية العربية.",
    ].join("\n");

    const { container } = render(<ThreadMarkdown text={markdown} />);

    expect(container.querySelector("h1")).toHaveAttribute("dir", "auto");
    expect(container.querySelector("h2")).toHaveAttribute("dir", "auto");

    const paragraphs = Array.from(container.querySelectorAll("p.transcript-message__paragraph"));
    expect(paragraphs.length).toBeGreaterThanOrEqual(4);
    for (const paragraph of paragraphs) {
      expect(paragraph).toHaveAttribute("dir", "auto");
    }

    const blockquote = container.querySelector("blockquote.transcript-message__blockquote");
    expect(blockquote).toHaveAttribute("dir", "rtl");

    const lists = Array.from(container.querySelectorAll("ul.transcript-message__list"));
    expect(lists).toHaveLength(2);
    expect(lists[0]).toHaveAttribute("dir", "rtl");
    expect(lists[1]).toHaveAttribute("dir", "rtl");

    const orderedLists = Array.from(container.querySelectorAll("ol.transcript-message__list"));
    expect(orderedLists.length).toBeGreaterThanOrEqual(2);
    expect(orderedLists[0]).toHaveAttribute("dir", "rtl");
    // Footnotes <ol> and its loose <li><p>...</p></li> also resolve to RTL.
    const footnoteList = container.querySelector("section[data-footnotes] ol");
    expect(footnoteList).toHaveAttribute("dir", "rtl");
    expect(container.querySelector("section[data-footnotes] li")).toHaveAttribute("dir", "rtl");

    // Tight list items keep dir="auto".
    expect(lists[0]?.querySelector("li")).toHaveAttribute("dir", "auto");

    // Inline code wrappers and <code> elements stay isolated LTR so leading code
    // spans never hijack an RTL paragraph's base direction.
    const inlineCodeWrappers = Array.from(
      container.querySelectorAll(".transcript-message__inline-code"),
    );
    expect(inlineCodeWrappers.length).toBeGreaterThanOrEqual(3);
    for (const wrapper of inlineCodeWrappers) {
      expect(wrapper).toHaveAttribute("dir", "ltr");
      expect(wrapper.querySelector("code.transcript-message__code")).toHaveAttribute("dir", "ltr");
    }

    // Pure Arabic table resolves its wrapper to RTL; English-header multi-script
    // table keeps its wrapper LTR while every <th>/<td> uses dir="auto".
    const tableWraps = Array.from(container.querySelectorAll(".thread-markdown__table-wrap"));
    expect(tableWraps).toHaveLength(2);
    expect(tableWraps[0]).toHaveAttribute("dir", "rtl");
    expect(tableWraps[1]).toHaveAttribute("dir", "ltr");

    for (const cell of container.querySelectorAll("th.thread-markdown__th, td.thread-markdown__td")) {
      expect(cell).toHaveAttribute("dir", "auto");
    }
  });

  it("re-syncs RTL table scroll edges when streaming direction changes and skips getComputedStyle on explicit-dir scrolls", () => {
    let scrollLeft = 0;
    const neutralTable = [
      "| 1 | 2 | 3 |",
      "| --- | --- | --- |",
      "| 10 | 20 | 30 |",
    ].join("\n");
    const arabicTable = [
      "| 1 | 2 | 3 |",
      "| --- | --- | --- |",
      "| 10 | 20 | مرحبا |",
    ].join("\n");

    const { container, rerender } = render(<ThreadMarkdown text={neutralTable} />);
    const wrap = container.querySelector<HTMLDivElement>(".thread-markdown__table-wrap")!;
    const scroller = container.querySelector<HTMLDivElement>(".thread-markdown__table-scroll")!;
    expect(wrap).toHaveAttribute("dir", "auto");

    Object.defineProperties(scroller, {
      clientWidth: { configurable: true, get: () => 300 },
      scrollWidth: { configurable: true, get: () => 640 },
      scrollLeft: { configurable: true, get: () => scrollLeft },
    });

    // Establish initial overflow edges while the table is still direction-neutral.
    fireEvent.scroll(scroller);
    expect(wrap).not.toHaveAttribute("data-scroll-left");
    expect(wrap).toHaveAttribute("data-scroll-right", "true");

    // When Arabic text arrives mid-stream, dir flips to "rtl" and horizontal
    // edges must re-sync immediately without waiting for a scroll/resize event.
    rerender(<ThreadMarkdown text={arabicTable} />);
    expect(wrap).toHaveAttribute("dir", "rtl");
    expect(wrap).toHaveAttribute("data-scroll-left", "true");
    expect(wrap).not.toHaveAttribute("data-scroll-right");

    // Subsequent scrolls on an explicit dir="rtl" table must not invoke getComputedStyle.
    const getComputedStyleSpy = vi.spyOn(window, "getComputedStyle");
    try {
      for (let step = 1; step <= 8; step += 1) {
        scrollLeft = -step * 20;
        fireEvent.scroll(scroller);
      }
      expect(getComputedStyleSpy).not.toHaveBeenCalled();
      expect(wrap).toHaveAttribute("data-scroll-right", "true");
    } finally {
      getComputedStyleSpy.mockRestore();
    }
  });

  it("isolates skill chips and directory chips as LTR inside RTL sentences", () => {
    const skillPath = "/Users/fixture-user/.agents/skills/release/SKILL.md";
    const { container } = render(
      <ThreadMarkdown
        skills={[
          {
            name: "release",
            description: "Release PwrAgent",
            path: skillPath,
            enabled: true,
          },
        ]}
        text={[
          `[$release](${skillPath}) نفّذ خطوات الإطلاق في`,
          "[@PwrAgnt](/Users/fixture-user/pwrdrvr/PwrAgnt).",
        ].join(" ")}
      />,
    );

    const paragraph = container.querySelector("p.transcript-message__paragraph");
    const skillChip = container.querySelector("[data-skill-chip]");
    const dirChip = container.querySelector(".directory-chip");
    expect(paragraph).toHaveAttribute("dir", "auto");
    expect(skillChip).toHaveAttribute("dir", "ltr");
    expect(dirChip).toHaveAttribute("dir", "ltr");
  });

  it("resolves enclosing blockquote, list, and table containers to RTL when starting with skill or directory chips", () => {
    const skillPath = "/Users/fixture-user/.agents/skills/release/SKILL.md";
    const markdown = [
      `> [$release](${skillPath}) نفّذ خطوات الإطلاق.`,
      "",
      `- [@PwrAgnt](~/pwrdrvr/PwrAgnt) راجع تغييرات المستودع`,
      "",
      "| المعرّف | الوصف |",
      "| --- | --- |",
      `| [$release](${skillPath}) إطلاق | جاهز |`,
    ].join("\n");

    const { container } = render(
      <ThreadMarkdown
        skills={[
          {
            name: "release",
            description: "Release PwrAgent",
            path: skillPath,
            enabled: true,
          },
        ]}
        text={markdown}
      />,
    );

    expect(container.querySelector("blockquote.transcript-message__blockquote"))
      .toHaveAttribute("dir", "rtl");
    expect(container.querySelector("ul.transcript-message__list"))
      .toHaveAttribute("dir", "rtl");
    expect(container.querySelector(".thread-markdown__table-wrap"))
      .toHaveAttribute("dir", "rtl");
  });

  it("resolves a tight list item with a leading fenced code block to RTL while keeping the code block LTR", () => {
    const markdown = [
      "- ```ts",
      "  const x = 1;",
      "  ```",
      "  مرحبا بالعالم",
    ].join("\n");

    const { container } = render(<ThreadMarkdown text={markdown} />);
    expect(container.querySelector("ul.transcript-message__list")).toHaveAttribute("dir", "rtl");
    expect(container.querySelector("ul.transcript-message__list > li")).toHaveAttribute("dir", "rtl");
    expect(container.querySelector(".transcript-codeblock")).toHaveAttribute("dir", "ltr");
  });
});
