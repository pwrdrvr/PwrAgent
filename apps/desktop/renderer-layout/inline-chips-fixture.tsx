import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  forgeReferenceKey,
  parseForgeReferenceUrl,
  type ForgeReferenceResolution,
  type SetTranscriptForgeReferencesRequest,
} from "@pwragent/shared/contracts/forge-references";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import "../src/renderer/src/styles/app.css";
import { ThreadMarkdown } from "../src/renderer/src/features/thread-detail/ThreadMarkdown";
import { PullRequestLinkProvider } from "../src/renderer/src/lib/pull-request-links";
import { ThreadLinkProvider } from "../src/renderer/src/lib/thread-links";

/**
 * Every chip kind `ThreadMarkdown` can place inside a line of prose, one
 * paragraph each, so a spec can measure each chip's label against the line
 * it interrupts. All names, paths, and numbers are made up.
 */
export const INLINE_CHIP_KINDS = {
  instance: "I started my [@Linux VM](pwragent://instance/linux-vm) instance for testing.",
  thread: "Pick this up in [Catalog follow-ups](pwragent://thread/fixture-linked-thread) when you are back.",
  pullRequest: "The fix landed in [ExampleOrg/catalog#42](https://github.com/ExampleOrg/catalog/pull/42) yesterday.",
  skill: "Run [$release-notes](/Users/example/.agents/skills/release-notes/SKILL.md) before tagging.",
  directory: "Everything lives under [@catalog](/Users/example/src/catalog) for now.",
  issue: "Signing is tracked in [#889](https://github.com/ExampleOrg/catalog/issues/889) for later.",
  closedIssue: "The crash in https://github.com/ExampleOrg/catalog/issues/861 is fixed.",
  stack: "The layers land as https://github.com/ExampleOrg/catalog/stack/4487 this week.",
} as const;

/** What the owner answers for each issue and stack link above. */
const FORGE_ANSWERS: Record<string, ForgeReferenceResolution> = {
  889: { forge: "github", host: "github.com", owner: "ExampleOrg", repo: "catalog", number: 889, kind: "issue",
    url: "https://github.com/ExampleOrg/catalog/issues/889", state: "open", title: "Sign Linux packages" },
  861: { forge: "github", host: "github.com", owner: "ExampleOrg", repo: "catalog", number: 861, kind: "issue",
    url: "https://github.com/ExampleOrg/catalog/issues/861", state: "completed", title: "Picker crash on unplug" },
  4487: { forge: "github", host: "github.com", owner: "ExampleOrg", repo: "catalog", number: 4487, kind: "stack",
    url: "https://github.com/ExampleOrg/catalog/stack/4487", open: true, trunk: "main",
    layers: [
      { number: 4368, state: "merged", url: "https://github.com/ExampleOrg/catalog/pull/4368", title: "Forge reference contract" },
      { number: 4371, state: "merged", url: "https://github.com/ExampleOrg/catalog/pull/4371", title: "Resolve numbers once" },
      { number: 4372, state: "open", url: "https://github.com/ExampleOrg/catalog/pull/4372", title: "Issue chips" },
      { number: 4375, state: "open", draft: true, url: "https://github.com/ExampleOrg/catalog/pull/4375", title: "Stack chips" },
    ] },
};

/** The owner's side of transcript issue and stack chips, answering at once. */
const forgeBridge = {
  setTranscriptForgeReferences: async (request: SetTranscriptForgeReferencesRequest) => ({
    statuses: request.updates.flatMap(({ url }) => {
      const parsed = parseForgeReferenceUrl(url);
      const reference = parsed && FORGE_ANSWERS[parsed.number];
      return reference ? [{ key: forgeReferenceKey(parsed), reference, fetchedAt: 1 }] : [];
    }),
  }),
  onTranscriptForgeReferenceStatuses: () => () => {},
};

export type InlineChipKind = keyof typeof INLINE_CHIP_KINDS;

const PR: PrSummary = {
  provider: "github.com",
  number: 42,
  org: "ExampleOrg",
  repo: "catalog",
  title: "Document the catalog import",
  state: "passing",
  checkState: "passing",
  lifecycleState: "open",
  reviewState: "ready_for_review",
  mergeState: "mergeable",
  url: "https://github.com/ExampleOrg/catalog/pull/42",
};

function thread(id: string, title: string, prs: PrSummary[] = []): NavigationThreadSummary {
  return {
    id,
    title,
    titleSource: "user",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: true, unread: false },
    prs,
  } as unknown as NavigationThreadSummary;
}

const activeThread = thread("fixture-active-thread", "Catalog import", [PR]);
const threads = [activeThread, thread("fixture-linked-thread", "Catalog follow-ups")];

const root = createRoot(document.getElementById("root")!);

const inlineChips = {
  /** `bridge: false` renders what a window with no owner answers shows: the authored links. */
  render(options: { theme: "dark" | "light"; textSize?: "xs" | "md" | "xl"; bridge?: boolean }) {
    (window as Window & { pwragent?: unknown }).pwragent = options.bridge === false ? undefined : forgeBridge;
    document.documentElement.dataset.theme = options.theme;
    if (!options.textSize || options.textSize === "md") {
      delete document.documentElement.dataset.transcriptText;
    } else {
      document.documentElement.dataset.transcriptText = options.textSize;
    }
    flushSync(() => root.render(
      <ThreadLinkProvider onShowThread={() => {}} threads={threads}>
        <PullRequestLinkProvider activeThread={activeThread} threads={threads}>
          <div style={{ padding: 24, width: 720, background: "var(--bg-app)" }}>
            {(Object.keys(INLINE_CHIP_KINDS) as InlineChipKind[]).map((kind) => (
              <div className="transcript-message__text" data-chip-kind={kind} key={kind} style={{ padding: "8px 12px" }}>
                <ThreadMarkdown text={INLINE_CHIP_KINDS[kind]} />
              </div>
            ))}
          </div>
        </PullRequestLinkProvider>
      </ThreadLinkProvider>,
    ));
  },
};

declare global {
  interface Window {
    inlineChips: typeof inlineChips;
  }
}

window.inlineChips = inlineChips;
