import { useCallback, useEffect, useRef, useState } from "react";
import type {
  PersonaDirectory,
  PersonaDispatchRequest,
  PersonaDispatchResult,
  PersonaMutation,
} from "@pwragent/shared/persona-directory";
import { useDesktopApi } from "../../lib/desktop-api";

function cleanIpcError(failure: unknown): string {
  const raw = failure instanceof Error ? failure.message : String(failure);
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "");
}

export function usePersonaDirectory() {
  const api = useDesktopApi();
  const [directory, setDirectory] = useState<PersonaDirectory>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const mutating = useRef(false);
  const pendingRefresh = useRef(false);
  const serial = useRef(0);
  const refresh = useCallback(async () => {
    if (!api?.readPersonaDirectory) return;
    if (mutating.current) {
      pendingRefresh.current = true;
      return;
    }
    const request = ++serial.current;
    try {
      const result = await api.readPersonaDirectory();
      if (serial.current === request) {
        setDirectory(result);
        setError(undefined);
      }
    } catch (failure) {
      if (serial.current === request) setError(String(failure));
    }
  }, [api]);
  const invalidate = useCallback(() => { serial.current++; }, []);
  useEffect(() => {
    void refresh();
    const unsubscribe = api?.onPersonaDirectoryChanged?.(() => { void refresh(); });
    window.addEventListener("focus", refresh);
    return () => {
      invalidate();
      unsubscribe?.();
      window.removeEventListener("focus", refresh);
    };
  }, [api, refresh, invalidate]);
  async function mutate(input: PersonaMutation) {
    if (!api?.mutatePersona || mutating.current) return;
    mutating.current = true;
    pendingRefresh.current = false;
    serial.current++;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.mutatePersona(input);
      setDirectory(result);
      return result;
    } catch (failure) {
      setError(String(failure));
    } finally {
      mutating.current = false;
      setBusy(false);
      if (pendingRefresh.current) {
        pendingRefresh.current = false;
        void refresh();
      }
    }
  }
  async function dispatch(input: PersonaDispatchRequest): Promise<PersonaDispatchResult> {
    if (!api?.dispatchPersona) throw new Error("Task delegation is unavailable.");
    try {
      const result = await api.dispatchPersona(input);
      void refresh();
      return result;
    } catch (failure) {
      throw new Error(cleanIpcError(failure), { cause: failure });
    }
  }
  return {
    directory,
    error,
    busy,
    refresh,
    mutate,
    dispatch,
    editable: Boolean(api?.mutatePersona),
    dispatchable: Boolean(api?.dispatchPersona),
  };
}
