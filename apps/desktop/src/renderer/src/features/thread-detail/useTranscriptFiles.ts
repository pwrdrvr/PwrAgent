import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { transcriptFileReference } from "@pwragent/shared/transcript-file-reference";
import {
  type MarkdownFileViewerContext,
  type ResolvedTranscriptFile,
  type ResolveTranscriptFilesResponse,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { useMarkdownFileSource } from "./useMarkdownFileSource";

type Files = Map<string, ResolvedTranscriptFile>;
type Resolution = { files: Files; reasons: Map<string, string> };
const EMPTY: Resolution = { files: new Map(), reasons: new Map() };

function previewReason(access: NonNullable<ResolveTranscriptFilesResponse["unavailable"]>) {
  const owner = access.owner || "the owning machine";
  switch (access.reason) {
    case "disabled": return `File pull is off on ${owner}. Check Settings › Federation › Allow file pull on that machine.`;
    case "offline": return access.owner ? `${owner} is offline.` : "The owning machine is offline.";
    case "unsupported": return `File pull isn't supported on ${owner}.`;
    case "unavailable": return `Could not check files on ${owner}.`;
  }
}

export const TranscriptFileRegistrationContext = createContext<(reference: string) => void>(() => undefined);

/** Existing Markdown code nodes supply candidates; never parse the growing message again. */
export function useTranscriptFileReference(text: string, enabled: boolean): void {
  const register = useContext(TranscriptFileRegistrationContext);
  const reference = useMemo(() => enabled && transcriptFileReference(text) ? text : undefined, [text, enabled]);
  useEffect(() => {
    if (reference) register(reference);
  }, [reference, register]);
}

export function useTranscriptFiles(
  desktopApi: Pick<DesktopApi, "resolveTranscriptFiles"> | undefined,
  context: MarkdownFileViewerContext | undefined,
) {
  const resolveFiles = desktopApi?.resolveTranscriptFiles;
  const { thread, federationTarget } = useMarkdownFileSource(context);
  const projectPath = context?.projectPath;
  const hydrator = useMemo(() => {
    const seen = new Set<string>();
    const pending = new Set<string>();
    const retrying = new Set<string>();
    const files: Files = new Map();
    const reasons = new Map<string, string>();
    let timer: number | undefined;
    let publish: ((resolution: Resolution) => void) | undefined;
    const schedule = (): void => {
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!resolveFiles || !publish || !pending.size) return;
        const references = [...pending];
        pending.clear();
        void resolveFiles({ references, thread, federationTarget, projectPath }).then((result) => {
          for (const file of result.files) files.set(file.reference, file);
          for (const reference of references) reasons.delete(reference);
          if (result.unavailable) {
            const reason = previewReason(result.unavailable);
            for (const reference of references) reasons.set(reference, reason);
          }
          publish?.({ files: new Map(files), reasons: new Map(reasons) });
        }).catch(() => {
          // An offline/older owner leaves code literal; never fall back to local stat.
        }).finally(() => {
          for (const reference of references) retrying.delete(reference);
        });
      }, 120);
    };
    return {
      register: (reference: string): void => {
        if (!resolveFiles || !(thread || projectPath) || seen.has(reference) || seen.size >= 128) return;
        seen.add(reference);
        pending.add(reference);
        schedule();
      },
      retry: (reference: string): void => {
        if (!reasons.has(reference) || retrying.has(reference)) return;
        retrying.add(reference);
        pending.add(reference);
        schedule();
      },
      subscribe: (listener: (resolution: Resolution) => void): (() => void) => {
        publish = listener;
        // React StrictMode may clear the first timer before re-subscribing.
        if (pending.size) schedule();
        return () => {
          publish = undefined;
          if (timer !== undefined) window.clearTimeout(timer);
          timer = undefined;
        };
      },
    };
  }, [resolveFiles, thread, federationTarget, projectPath]);
  const [resolved, setResolved] = useState<{ hydrator: typeof hydrator; resolution: Resolution }>();
  useEffect(() => hydrator.subscribe((resolution) => setResolved({ hydrator, resolution })), [hydrator]);
  return {
    ...(resolved?.hydrator === hydrator ? resolved.resolution : EMPTY),
    register: hydrator.register,
    retry: hydrator.retry,
  };
}
