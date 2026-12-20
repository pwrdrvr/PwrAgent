import { useCallback, useEffect, useRef, useState } from "react";
import type { PersonaDirectory, PersonaMutation } from "@pwragent/shared/persona-directory";
import { useDesktopApi } from "../../lib/desktop-api";

export function usePersonaDirectory() {
  const api = useDesktopApi();
  const [directory, setDirectory] = useState<PersonaDirectory>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const mutating = useRef(false);
  const serial = useRef(0);
  const refresh = useCallback(async () => {
    if (!api?.readPersonaDirectory || mutating.current) return;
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
    window.addEventListener("focus", refresh);
    return () => {
      invalidate();
      window.removeEventListener("focus", refresh);
    };
  }, [refresh, invalidate]);
  async function mutate(input: PersonaMutation) {
    if (!api?.mutatePersona || mutating.current) return;
    mutating.current = true;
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
    }
  }
  return { directory, error, busy, refresh, mutate, editable: Boolean(api?.mutatePersona) };
}
