import { createContext, useCallback, useContext, useState } from "react";

export const TranscriptDisclosureEntry = createContext("");
export const TranscriptDisclosures = createContext<Set<string> | undefined>(undefined);

export const detailDisclosureKey = (id: string) => `detail:${id}`;
export const subagentDisclosureKey = (id: string) => `subagent:${id}`;

// Explicitly closing a parent ends its child's disclosure session. A virtual
// unmount leaves the remembered control in place for its return to the viewport.
export function useForgetTranscriptDisclosure() {
  const entryId = useContext(TranscriptDisclosureEntry);
  const remembered = useContext(TranscriptDisclosures);
  return (control: string) => remembered?.delete(JSON.stringify([entryId, control]));
}

// Standalone cards own their disclosure. In a transcript the mounted row also
// remembers opened controls for its next trip through the virtual window.
export function useTranscriptDisclosure(control: string) {
  const entryId = useContext(TranscriptDisclosureEntry);
  const key = JSON.stringify([entryId, control]);
  const remembered = useContext(TranscriptDisclosures);
  const [local, setLocal] = useState(() => remembered?.has(key) ?? false);
  const expanded = remembered?.has(key) ?? local;
  const change = useCallback((value: boolean | ((previous: boolean) => boolean)) => {
    if (!remembered) {
      setLocal(value);
      return;
    }
    const next = typeof value === "boolean" ? value : value(remembered.has(key));
    if (next) remembered.add(key);
    else remembered.delete(key);
    setLocal(next);
  }, [key, remembered]);
  return [expanded, change] as const;
}
