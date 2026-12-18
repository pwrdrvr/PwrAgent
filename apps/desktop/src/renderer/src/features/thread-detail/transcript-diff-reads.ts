import { useMemo } from "react";
import type {
  AppServerThreadFileDiff,
  AppServerThreadFileDiffRef,
  GetThreadFileDiffResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import { getDesktopApi, type DesktopApi } from "../../lib/desktop-api";
import { createTranscriptReadCache, useTranscriptIntent } from "../../lib/transcript-prefetch";

const diffs = createTranscriptReadCache<GetThreadFileDiffResponse>(response =>
  typeof response.diff === "string" && !response.omittedReason
);
type Reader = NonNullable<DesktopApi["getThreadFileDiff"]>;

// A live turn reuses its ref key when the patch changes, even if the line
// counts stay the same. Its ref object belongs to that notification. Replay
// refs include a content hash and can share reads across deserialization.
const liveVersions = new WeakMap<AppServerThreadFileDiffRef, number>();
let nextVersion = 0;
function cacheKey(ref: AppServerThreadFileDiffRef) {
  if (ref.source !== "live") return ref.key;
  let version = liveVersions.get(ref);
  if (version === undefined) {
    version = nextVersion++;
    liveVersions.set(ref, version);
  }
  return JSON.stringify([ref.key, version]);
}

export function readTranscriptDiff(reader: Reader, ref: AppServerThreadFileDiffRef) {
  return diffs.read(reader, cacheKey(ref), () => reader({ ref }));
}

export function mergeDiffResponses(responses: GetThreadFileDiffResponse[]) {
  const omitted = responses.find(response => response.omittedReason);
  return omitted ?? { diff: responses.map(response => response.diff).filter(Boolean).join("\n") };
}

export function peekTranscriptDiff(reader: Reader | undefined, refs: AppServerThreadFileDiffRef[]) {
  const responses: GetThreadFileDiffResponse[] = [];
  for (const ref of refs) {
    const response = diffs.peek(reader, cacheKey(ref));
    if (!response) return undefined;
    responses.push(response);
  }
  return mergeDiffResponses(responses);
}

export function useDiffIntent(diff?: AppServerThreadFileDiff, activityRead?: () => Promise<unknown>) {
  const reads = useMemo(() => {
    if (activityRead) return [activityRead];
    if (!diff || diff.diff || diff.omittedReason) return [];
    return (diff.diffRefs ?? (diff.diffRef ? [diff.diffRef] : [])).map((ref) => async () => {
      const reader = getDesktopApi()?.getThreadFileDiff;
      if (reader) await readTranscriptDiff(reader, ref);
    });
  }, [activityRead, diff]);
  return useTranscriptIntent(reads);
}
