import type { ComposerDraftRecoveryCandidate } from "@pwragent/shared/contracts/composer-drafts";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  NavigationLaunchpadFileAttachment,
  NavigationLaunchpadImageAttachment,
} from "@pwragent/shared/contracts/navigation";
import { buildDirectoryReferenceMarkdown } from "../../lib/directory-references";
import { isPendingEntryId } from "../../lib/pending-entry-id";
import { transcriptPromptsNewestFirst } from "../../lib/segmented-transcript";
import { rewoundPrompt } from "../thread-detail/thread-rewind";
import { serializeDraftWithSkillTokens } from "./composer-mention-tokens";
import type { ComposerDraftSnapshot } from "./useComposerDraftStore";
import { snapshotFromDraftRecord } from "./useDurableComposerDraftStore";

/** File-reference pills appear as Markdown at the end of the sent text. */
export function appendFileReferenceMarkdown(
  text: string,
  fileRefs: readonly NavigationLaunchpadFileAttachment[],
): string {
  const references = fileRefs.filter((file) => !file.originalInput)
    .map((file) => buildDirectoryReferenceMarkdown({ label: file.label, path: file.path }))
    .join("\n");
  return references ? (text ? `${text}\n\n${references}` : references) : text;
}

type SentPrompt = { snapshot: ComposerDraftSnapshot; timestamp?: number };

function promptKey(text: string, images: readonly NavigationLaunchpadImageAttachment[]): string {
  return JSON.stringify([text.trim(), images.map(({ url }) => url)]);
}

export function buildComposerPromptRecall(
  candidates: readonly ComposerDraftRecoveryCandidate[],
  entries: readonly AppServerThreadEntry[],
  scopeKey: string,
  allowLocalImages: boolean,
  limit: number,
): ComposerDraftSnapshot[] {
  const parked: ComposerDraftSnapshot[] = [];
  const journal = new Map<string, SentPrompt>();
  for (const candidate of candidates) {
    if (candidate.scopeKey !== scopeKey) continue;
    if (candidate.status !== "abandoned" && candidate.status !== "sent") continue;
    const snapshot = snapshotFromDraftRecord(candidate);
    const files = snapshot.fileAttachments ?? [];
    const text = candidate.sentText ?? appendFileReferenceMarkdown(
      serializeDraftWithSkillTokens(snapshot.draft, snapshot.skillTokens).trim(),
      files,
    );
    if (!text.trim() && !snapshot.imageAttachments.length && !files.length && !snapshot.skillTokens.length) continue;
    if (candidate.status === "abandoned") {
      parked.push(snapshot);
    } else {
      const key = promptKey(text, snapshot.imageAttachments);
      if (!journal.has(key)) journal.set(key, { snapshot, timestamp: candidate.updatedAt });
    }
  }

  const transcript: SentPrompt[] = [];
  const seen = new Set<string>();
  for (const entry of limit > 0 ? transcriptPromptsNewestFirst(entries) : []) {
    if (entry.origin || isPendingEntryId(entry.id)) continue;
    const { text, imageAttachments } = rewoundPrompt(entry, allowLocalImages);
    if (!text.trim() && !imageAttachments.length) continue;
    const key = promptKey(text, imageAttachments);
    if (seen.has(key)) continue;
    seen.add(key);
    const saved = journal.get(key);
    journal.delete(key);
    transcript.push({
      snapshot: saved?.snapshot ?? { draft: text, imageAttachments, skillTokens: [] },
      timestamp: entry.createdAt ?? entry.startedAtMs,
    });
    if (transcript.length >= limit) break;
  }

  // Transcript order is authoritative. Timestamps only place entries absent
  // from the loaded transcript, such as an accepted send awaiting its echo.
  const journalOnly = [...journal.values()];
  const history = [...parked];
  let journalIndex = 0;
  for (const prompt of transcript) {
    while (prompt.timestamp !== undefined
      && (journalOnly[journalIndex]?.timestamp ?? -Infinity) > prompt.timestamp) {
      history.push(journalOnly[journalIndex++].snapshot);
    }
    history.push(prompt.snapshot);
  }
  history.push(...journalOnly.slice(journalIndex).map(({ snapshot }) => snapshot));
  return history;
}
