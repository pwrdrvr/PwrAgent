import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/app.css";
import { ComposerTiptapInput } from "../src/renderer/src/features/composer/ComposerTiptapInput";
import { DataTooltipLayer } from "../src/renderer/src/lib/DataTooltipLayer";
import { PrChip } from "../src/renderer/src/features/pr-status/PrChip";

/**
 * Draft PR chips wherever a chip can carry an `org/repo` prefix: the reply
 * composer, the Star Map's compact composer, and a sidebar chip with its
 * repository shown. A prefix-free sidebar chip is the control. All names
 * and numbers are made up.
 */

function prMention(id: string, number: number, modifiers: string[]) {
  return {
    type: "mention",
    attrs: {
      kind: "pull-request",
      name: `#${number}`,
      path: `https://github.com/ExampleOrg/catalog-api/pull/${number}`,
      id,
      prChipModifiers: modifiers,
    },
  };
}

function editorDocument() {
  return {
    type: "doc",
    content: [{
      type: "paragraph",
      content: [
        { type: "text", text: "Rebase " },
        prMention("draft-pending", 5308, ["pr-chip--draft", "pr-chip--pending"]),
        { type: "text", text: " onto main, then compare it with " },
        prMention("draft-failing", 77, ["pr-chip--draft", "pr-chip--failing"]),
        { type: "text", text: " before opening a pull request." },
      ],
    }],
  };
}

function Editor(props: { id: string }) {
  return (
    <ComposerTiptapInput
      id={props.id}
      label="Reply"
      value="Rebase onto main"
      placeholder="Reply"
      skillTokens={[]}
      onChange={() => undefined}
      editorDocument={editorDocument() as never}
    />
  );
}

const DRAFT_PR: PrSummary = {
  provider: "github.com",
  number: 4182,
  org: "ExampleOrg",
  repo: "catalog-api",
  title: "Draft the catalog import",
  state: "pending",
  checkState: "pending",
  lifecycleState: "open",
  reviewState: "draft",
  mergeState: "mergeable",
  url: "https://github.com/ExampleOrg/catalog-api/pull/4182",
};

const root = createRoot(document.getElementById("root")!);

const preference = Promise.withResolvers<{ fallback: "squash" }>();
const prChipDraftBar = {
  renderOpenPullRequest(held: boolean, subject = "Catalog validation ".repeat(12)) {
    const api = {
      readThreadPullRequestMerge: () => preference.promise,
      manageThreadDependencies: async () => ({
        dependencies: [],
        mergeHolds: held ? [{ conditions: [{ when: "marked_done", subject }] }] : [],
      }),
      onAgentEvent: () => () => {},
    } as unknown as DesktopApi;
    flushSync(() => root.render(
      <div style={{ padding: 24 }}>
        <PrChip
          pr={{ ...DRAFT_PR, title: "Catalog import", reviewState: "ready_for_review", allowedMergeMethods: ["squash", "rebase"] }}
          showRepoPrefix
          onOpen={() => undefined}
          cardActions
          cardPlacement="inline"
          merge={{ thread: { backend: "codex", threadId: "catalog" }, service: { api, merge: async () => false } }}
        />
        <p>Following message</p>
        <DataTooltipLayer />
      </div>,
    ));
  },
  finishLookup() {
    preference.resolve({ fallback: "squash" });
  },
  render(options: { editorTextSize: "xs" | "sm" | "md" | "lg" | "xl" }) {
    document.documentElement.dataset.theme = "dark";
    if (options.editorTextSize === "md") {
      delete document.documentElement.dataset.editorText;
    } else {
      document.documentElement.dataset.editorText = options.editorTextSize;
    }
    flushSync(() => root.render(
      <div style={{ padding: 24, display: "grid", gap: 24, background: "var(--bg-app)" }}>
        <form className="composer" data-surface="composer" style={{ width: 760 }} onSubmit={(event) => event.preventDefault()}>
          <Editor id="reply-full" />
        </form>
        <div className="compact-composer" data-surface="compact" style={{ width: 420 }}>
          <Editor id="reply-compact" />
        </div>
        <div className="sidebar" data-surface="sidebar-prefixed" style={{ width: 320 }}>
          <PrChip pr={DRAFT_PR} showRepoPrefix onOpen={() => undefined} />
        </div>
        <div className="sidebar" data-surface="sidebar-plain" style={{ width: 320 }}>
          <PrChip pr={DRAFT_PR} showRepoPrefix={false} onOpen={() => undefined} />
        </div>
      </div>,
    ));
  },
};

declare global {
  interface Window {
    prChipDraftBar: typeof prChipDraftBar;
  }
}

window.prChipDraftBar = prChipDraftBar;
