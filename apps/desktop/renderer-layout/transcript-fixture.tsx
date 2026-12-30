import { createRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { AppServerThreadEntry, AppServerThreadMessageEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadViewportState } from "../src/renderer/src/lib/useThreadSessionState";
import { recordTranscriptAppend } from "../src/renderer/src/lib/transcript-append";
import { TranscriptList } from "../src/renderer/src/features/thread-detail/TranscriptList";
import { TranscriptMessage } from "../src/renderer/src/features/thread-detail/TranscriptMessage";
import { useTranscriptWindow } from "../src/renderer/src/features/thread-detail/useTranscriptWindow";
import { ImageGalleryLayer, openImageGallery } from "../src/renderer/src/features/thread-detail/ImageGalleryLayer";
import { collectThreadImageGallery } from "../src/renderer/src/features/thread-detail/thread-image-gallery";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";

import { appendAssistantText } from "../src/renderer/src/lib/assistant-text-stream";
import { ThreadMarkdown } from "../src/renderer/src/features/thread-detail/ThreadMarkdown";
import { ThreadFindBar } from "../src/renderer/src/features/thread-detail/ThreadFindBar";

import { checkInteractiveHitTests, checkNoHorizontalOverflow, checkFocusRingContainment } from "./ui-invariants";

const panel = createRef<HTMLElement>();
let findOpen = false;
let pending: AppServerThreadMessageEntry | undefined;
const root = createRoot(document.getElementById("root")!);
const turn = { id: "capture", status: "completed", startedAt: 100, completedAt: 10_000 } as const;

function screenshotSource(index: number, height: number): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="165" height="${height}"><text x="5" y="16">${index}</text></svg>`;
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

function screenshot(index: number): AppServerThreadEntry {
  return {
    type: "activity",
    id: `screenshot-${index}`,
    turn,
    summary: "Captured the dashboard",
    status: "completed",
    details: [{
      kind: "read",
      id: `read-${index}`,
      label: "Screenshot",
      images: [{
        type: "image",
        url: screenshotSource(index, 50),
        alt: `Dashboard ${index}`,
      }],
    }],
  };
}

function message(id: string, text: string): AppServerThreadEntry {
  return { type: "message", id, role: "user", text };
}

const first = message("intro", "Capture the dashboard layouts.");
const captures = Array.from({ length: 12 }, (_, index) => screenshot(index));
const final: AppServerThreadEntry = {
  type: "message", id: "answer", role: "assistant", phase: "final",
  text: "The dashboards are ready.", turn,
};
const tail = [message("follow-up", "Confirm the filters and the small-screen layout.")];
const reply: AppServerThreadEntry = {
  type: "message", id: "new-reply", role: "assistant", text: "I checked the next dashboard.",
};
const history = [message("older", "Earlier turn.\n\nIts content arrived on a history page.")];

const replayedCommentary: AppServerThreadEntry = {
  type: "message", id: "replayed-commentary", role: "assistant", phase: "commentary",
  text: "I am checking the layout.",
};
const duplicateGroups = [
  replayedCommentary,
  message("steer", "Check the filters too."),
  { ...replayedCommentary },
  ...tail,
];
const navigationMessages = Array.from({ length: 8 }, (_, index) =>
  message(`navigation-${index}`, `Dashboard follow-up ${index + 1}`),
);

const defaultTranscript = {
  activeTurnId: undefined as string | undefined,
  activeTurnStartedAt: undefined as number | undefined,
  entries: [first, ...captures, final, ...tail],
  loading: false,
  loadingMore: false,
  gap: false,
  runningTurnUsageText: undefined as string | undefined,
  restoredViewport: undefined as ThreadViewportState | undefined,
  pendingStatusText: "Working",
  prependAnchorId: "intro",
};
let transcript = defaultTranscript;
let threadId: string | undefined;
let panelHeight = 240;
let useWindow = false;
let rewind: { disabledReason?: string; messageIds: ReadonlySet<string> } | undefined;
let savedViewport: ThreadViewportState | undefined;
function saveViewport(viewport?: ThreadViewportState) {
  savedViewport = viewport;
}

function WindowedTranscriptList({
  transcript: state,
  pending: pendingMessage,
  threadId: currentThreadId,
}: {
  transcript: typeof defaultTranscript;
  pending?: AppServerThreadMessageEntry;
  threadId?: string;
}) {
  const win = useTranscriptWindow({
    entries: state.entries,
    onLoadOlder: async () => undefined,
    threadKey: currentThreadId,
  });
  return (
    <TranscriptList
      {...state}
      entries={win.visibleEntries}
      pagination={win.visiblePagination}
      prependAnchorId={win.contiguousStartEntry?.id}
      pendingAssistantMessage={pendingMessage}
      threadId={currentThreadId}
      onViewportChange={saveViewport}
      parentThreadBackend="codex"
      rewind={rewind && { ...rewind, onOpen: () => undefined }}
      onOpenImage={(image) => {
        const gallery = collectThreadImageGallery(state.entries);
        const items = gallery.length > 0 ? gallery : [image];
        const index = Math.max(0, items.findIndex((candidate) => candidate.url === image.url));
        openImageGallery({
          items: items.map((item) => ({ src: item.url, alt: item.alt ?? "Transcript image" })),
          index,
        });
      }}
      onLoadOlder={win.loadOlder}
    />
  );
}

function draw() {
  flushSync(() => root.render(
    <>
      {findOpen && <ThreadFindBar containerRef={panel} onClose={() => { findOpen = false; draw(); }} />}
      <section ref={panel} className="transcript-panel" style={{ display: "flex", width: 800, height: panelHeight }}>
        {useWindow ? (
          <WindowedTranscriptList transcript={transcript} pending={pending} threadId={threadId} />
        ) : (
          <TranscriptList
            {...transcript}
            pendingAssistantMessage={pending}
            threadId={threadId}
            onViewportChange={saveViewport}
            parentThreadBackend="codex"
            rewind={rewind && { ...rewind, onOpen: () => undefined }}
            onOpenImage={(image) => {
              const gallery = collectThreadImageGallery(transcript.entries);
              const items = gallery.length > 0 ? gallery : [image];
              const index = Math.max(0, items.findIndex((candidate) => candidate.url === image.url));
              openImageGallery({
                items: items.map((item) => ({ src: item.url, alt: item.alt ?? "Transcript image" })),
                index,
              });
            }}
            pagination={transcript.gap ? {
              supportsPagination: true, hasPreviousPage: true, previousCursor: "pwf3:window:older",
              window: { membership: "now", deferred: true, fragments: [] },
            } : undefined}
            onLoadDetails={async () => { requests.push("details"); }}
            onLoadOlder={async () => { requests.push("older"); }}
          />
        )}
      </section>
      <ImageGalleryLayer />
    </>,
  ));
}

export type TranscriptUpdate =
  | "tools" | "usage" | "pricing" | "loading" | "saved-viewport"
  | "prepend" | "prepend-and-append" | "finish" | "regroup" | "image";

const fixtureEntries = {
  gallery: defaultTranscript.entries,
  replay: duplicateGroups,
  navigation: navigationMessages,
};

const requests: string[] = [];
const transcriptLayout = {
  visualization(content: string | null, text = '::visualize{"path":"/work/chart.html","title":"Throughput","mode":"wide"}', remote = false) {
    const thread = { backend: "codex", threadId: "visual" } as const;
    flushSync(() => root.render(
      <main>
        <TranscriptMessage
          parentThreadId={thread.threadId}
          skills={[]}
          parentThreadBackend={thread.backend}
          fileViewerContext={{
            key: "visual", title: "Files", thread,
            ...(remote && { federationTarget: { scope: "remote", instanceId: "test-owner" } }),
          }}
          desktopApi={{
            copyText: async () => undefined,
            readMarkdownFile: async ({ path }) => content === null ? { path, error: "Offline" } : { path, content },
          }}
          message={{ type: "message", id: "visual", role: "assistant", text, parts: [{ type: "text", text }] }}
        />
      </main>,
    ));
  },
  visualizationControls() {
    const card = document.querySelector<HTMLElement>(".visualization")!;
    const surface = "Inline visualization";
    return {
      overflow: checkNoHorizontalOverflow(card, { surface }),
      hits: checkInteractiveHitTests(card, { surface, selector: "button" }),
    };
  },
  reads: () => requests,
  controls() {
    const root = panel.current!.querySelector(".transcript-list__gaps")!;
    const surface = "Remote transcript gaps";
    return {
      overflow: checkNoHorizontalOverflow(root, { surface }),
      hits: checkInteractiveHitTests(root, { surface, selector: "button" }),
      focus: checkFocusRingContainment(document.activeElement as HTMLElement, root, { surface, alreadyFocused: true }),
    };
  },
  find(open: boolean) {
    findOpen = open;
    draw();
  },
  renderedFindOracle(query: string) {
    const host = document.createElement("div");
    const reference = createRoot(host);
    const entries = pending ? [...transcript.entries, pending] : transcript.entries;
    try {
      flushSync(() => reference.render(entries.map(entry => entry.type === "message" && (
        <div key={entry.id} data-oracle-entry={entry.id}><ThreadMarkdown text={entry.text} /></div>
      ))));
      const hits: string[] = [];
      const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        for (const _hit of (node.nodeValue ?? "").matchAll(pattern)) {
          hits.push(node.parentElement!.closest<HTMLElement>("[data-oracle-entry]")!.dataset.oracleEntry!);
        }
      }
      return hits;
    } finally {
      flushSync(() => reference.unmount());
    }
  },
  editReply(text: string, replace = false) {
    const message = { type: "message", id: "search-preview", role: "assistant", text } as const;
    pending = replace ? message : appendAssistantText(message, pending, text);
    draw();
  },
  reset(identified = true, contents: keyof typeof fixtureEntries = "gallery") {
    flushSync(() => root.render(null));
    findOpen = false;
    pending = undefined;
    panelHeight = 240;
    useWindow = false;
    rewind = undefined;
    threadId = identified ? "codex:fixture" : undefined;
    const entries = fixtureEntries[contents];
    transcript = { ...defaultTranscript, entries, prependAnchorId: entries[0]!.id };
    draw();
  },
  renderEntries(
    entries: AppServerThreadEntry[],
    options: {
      height?: number;
      activeTurnId?: string;
      activeTurnStartedAt?: number;
      pendingStatusText?: string;
      /** Messages that offer Rewind, and why it is unavailable if it is. */
      rewind?: { disabledReason?: string; messageIds: string[] };
      theme?: "dark" | "light";
      useWindow?: boolean;
      gap?: boolean;
    } = {},
  ) {
    flushSync(() => root.render(null));
    findOpen = false;
    pending = undefined;
    useWindow = Boolean(options.useWindow);
    rewind = options.rewind && {
      disabledReason: options.rewind.disabledReason,
      messageIds: new Set(options.rewind.messageIds),
    };
    if (options.theme) {
      document.documentElement.dataset.theme = options.theme;
    } else {
      delete document.documentElement.dataset.theme;
    }
    panelHeight = options.height ?? 560;
    threadId = "acp:grok:fixture";
    transcript = {
      ...defaultTranscript,
      gap: !!options.gap,
      activeTurnId: options.activeTurnId,
      activeTurnStartedAt: options.activeTurnStartedAt,
      entries,
      pendingStatusText: options.pendingStatusText ?? (options.activeTurnId ? "Thinking…" : ""),
      prependAnchorId: entries[0]?.id ?? "start",
    };
    draw();
  },
  reopen() {
    flushSync(() => root.render(null));
    transcript = { ...transcript, restoredViewport: savedViewport };
    draw();
  },
  appendReply(id = reply.id) {
    transcript = {
      ...transcript,
      entries: recordTranscriptAppend(transcript.entries, [...transcript.entries, { ...reply, id }]),
    };
    draw();
  },
  appendEntry(entry: AppServerThreadEntry) {
    transcript = {
      ...transcript,
      entries: recordTranscriptAppend(transcript.entries, [...transcript.entries, entry]),
    };
    draw();
  },
  async update(kind: TranscriptUpdate) {
    if (kind === "image") {
      const image = document.querySelector<HTMLImageElement>('img[alt="Dashboard 0"]')!;
      image.src = screenshotSource(0, 100);
      await image.decode();
      return;
    }
    const { entries } = transcript;
    switch (kind) {
      case "tools":
        transcript = { ...transcript, pendingStatusText: "Working on the next tool call" };
        break;
      case "usage":
        transcript = { ...transcript, runningTurnUsageText: "Usage: 900 in · 100 out" };
        break;
      case "pricing":
        transcript = {
          ...transcript,
          entries: entries.some((entry) => entry.id === "live-turn-usage-capture") ? entries : [
            ...entries, {
              type: "activity", id: "live-turn-usage-capture", summary: "Turn usage: 900 in · 100 out",
              turn, status: "completed", details: [],
            },
          ],
        };
        break;
      case "loading":
        transcript = { ...transcript, loading: !transcript.loading };
        break;
      case "saved-viewport":
        transcript = {
          ...transcript, restoredViewport: { scrollTop: 999, distanceFromBottom: 0, isGluedToBottom: true },
        };
        break;
      case "prepend":
      case "prepend-and-append": {
        const expanded = entries.some((entry) => entry.id === "older") ? entries : [...history, ...entries];
        const append = kind === "prepend-and-append" && !expanded.some((entry) => entry.id === "new-reply");
        transcript = {
          ...transcript,
          entries: append ? [...expanded, reply] : expanded,
          prependAnchorId: "older",
        };
        break;
      }
      case "finish":
        transcript = { ...transcript, pendingStatusText: "" };
        break;
      case "regroup": {
        const firstCapture = entries.indexOf(captures[0]);
        if (!entries.some((entry) => entry.id === "late-tool")) {
          transcript = {
            ...transcript,
            entries: [...entries.slice(0, firstCapture), {
              type: "activity", id: "late-tool", summary: "Read the dashboard layout",
              turn, status: "completed", details: [{ kind: "read", id: "read-layout", label: "Read layout" }],
            }, ...entries.slice(firstCapture)],
          };
        }
        break;
      }
    }
    draw();
  },
};

Object.assign(window, { transcriptLayout });
declare global {
  interface Window {
    transcriptLayout: typeof transcriptLayout;
  }
}
