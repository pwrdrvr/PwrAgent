import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { cleanup, render, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { StrictMode } from "react";
import { afterEach, beforeAll, expect, it } from "vitest";
import {
  MarkdownRenderingOptionsProvider,
  useIncrementalMarkdownRenderer,
} from "../../../lib/markdown-rendering-options";
import { ThreadLinkProvider } from "../../../lib/thread-links";
import { ThreadMarkdown } from "../ThreadMarkdown";

// The promise: a streamed message shows the same links as a fresh render of
// the same text, whatever the chunking and whenever the linked thread appears
// or disappears. Code-span URLs, labelled code links and thread URLs are the
// cases inline-code linking added.

const THREAD_ID = "0198c6f2-3b1a-7c00-8000-000000000001";
function fixtureThread(overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id: THREAD_ID,
    title: "Fixture thread",
    titleSource: "generated",
    source: "codex",
    linkedDirectories: [],
    inbox: { unread: false },
    ...overrides,
  } as NavigationThreadSummary;
}
const KNOWN = [fixtureThread()];
const UNKNOWN: NavigationThreadSummary[] = [];

const segment = fc.constantFrom(
  "alpha",
  "see",
  "`https://linear.app/example-org/issue/ACME-42/slug`",
  "`http://localhost:5173/status`",
  "`https://github.com/org/repo/compare/v1.0...v2.0`",
  "`https://github.com/.../pull/1`",
  "`https://api.github.com/repos/{owner}/{repo}`",
  `\`pwragent://thread/${THREAD_ID}\``,
  "`linear.app/example`",
  "`pnpm test`",
  "` https://example.com/padded`",
  "[`https://example.com/docs`](https://example.com/docs)",
  "[`the docs`](https://example.com/docs)",
  "https://example.com/bare",
);
const block = fc.tuple(
  fc.constantFrom("", "- ", "> "),
  fc.array(segment, { minLength: 1, maxLength: 6 }),
).map(([prefix, words]) => `${prefix}${words.join(" ")}`);
const documentText = fc.array(block, { minLength: 1, maxLength: 5 }).map((blocks) => blocks.join("\n\n"));

type Command = { kind: "append"; size: number } | { kind: "toggleThread" };
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.integer({ min: 1, max: 24 }).map((size) => ({ kind: "append" as const, size })) },
  { weight: 1, arbitrary: fc.constant({ kind: "toggleThread" as const }) },
);
type Scenario = [text: string, knownAtStart: boolean, commands: Command[]];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  documentText,
  fc.boolean(),
  fc.array(command, { minLength: 1, maxLength: 30, size: "max" }),
);

// The oracle mounts beside the streamed message under the same provider, so
// both see the same thread-link history. A mounted chip keeps its thread
// resolvable after the thread leaves the list (`getMountedLink`); that is the
// provider's rule, not the markdown's, and a separate provider would differ.
function Harness(props: { checks: number; known: boolean; streamed: string; fresh: string }) {
  return (
    <ThreadLinkProvider onShowThread={() => undefined} threads={props.known ? KNOWN : UNKNOWN}>
      <div data-testid="streamed">
        <StrictMode>
          <MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled>
            <ThreadMarkdown text={props.streamed} />
          </MarkdownRenderingOptionsProvider>
        </StrictMode>
      </div>
      <div data-testid="fresh" key={props.checks}>
        <MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled={false}>
          <ThreadMarkdown text={props.fresh} />
        </MarkdownRenderingOptionsProvider>
      </div>
    </ThreadLinkProvider>
  );
}

function replay([text, knownAtStart, commands]: Scenario): void {
  let cursor = 0;
  let known = knownAtStart;
  let checks = 0;
  const view = render(<Harness checks={checks} known={known} streamed="" fresh="" />);

  const check = (label: string) => {
    const content = text.slice(0, cursor);
    checks += 1;
    view.rerender(<Harness checks={checks} known={known} streamed={content} fresh={content} />);
    expect({
      label,
      content,
      html: view.getByTestId("streamed").innerHTML,
    }).toEqual({ label, content, html: view.getByTestId("fresh").innerHTML });
  };

  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "append") {
        if (cursor >= text.length) continue;
        cursor = Math.min(text.length, cursor + cmd.size);
      } else {
        known = !known;
      }
      check(`${step}: ${cmd.kind}`);
    }
    cursor = text.length;
    check("final");
  } finally {
    view.unmount();
  }
}

beforeAll(async () => {
  function Readiness() {
    return useIncrementalMarkdownRenderer() ? "ready" : "loading";
  }
  const view = render(
    <MarkdownRenderingOptionsProvider mathEnabled={false} incrementalEnabled>
      <Readiness />
    </MarkdownRenderingOptionsProvider>,
  );
  await waitFor(() => expect(view.container.textContent).toBe("ready"));
  cleanup();
});

afterEach(() => {
  cleanup();
});

it("streams inline-code links exactly as a fresh render shows them", () => {
  fc.assert(fc.property(scenario, replay), { numRuns: 5 });
});
