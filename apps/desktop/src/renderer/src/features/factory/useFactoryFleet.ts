import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  MAX_FACTORY_FLEET_REPOSITORIES,
  type FactoryFleetCommand,
  type FactoryFleetCommandResult,
  type FactoryFleetView,
} from "@pwragent/shared/factory-fleet";

type RunFleetCommand = (command: FactoryFleetCommand) => Promise<FactoryFleetCommandResult>;

export type FactoryFleetSource = {
  view?: FactoryFleetView;
  loading: boolean;
  error?: string;
  refresh: () => Promise<void>;
  /** Runs one change, then reads the machines again, whatever the answer was. */
  run: RunFleetCommand;
};

function failure(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Could not read the machines.";
}

/**
 * The machines of the given projects. It reads when it mounts, after a change,
 * when the window gets focus and on request. Reads never overlap: a slow
 * connection must not collect a second set of requests to every machine.
 */
export function useFactoryFleet(
  send: RunFleetCommand,
  repositoryKeys: readonly string[],
): FactoryFleetSource {
  const [state, setState] = useState<{ view?: FactoryFleetView; error?: string }>({});
  const [loading, setLoading] = useState(true);
  const keyText = repositoryKeys.slice(0, MAX_FACTORY_FLEET_REPOSITORIES).join("\n");
  const keys = useMemo(() => (keyText ? keyText.split("\n") : []), [keyText]);
  const latest = useRef({ send, keys });
  useEffect(() => {
    latest.current = { send, keys };
  });
  const reading = useRef<Promise<void> | undefined>(undefined);
  const again = useRef(false);
  const mounted = useRef(false);

  const refresh = useCallback((): Promise<void> => {
    if (reading.current) {
      again.current = true;
      return reading.current;
    }
    const read = async () => {
      setLoading(true);
      do {
        again.current = false;
        try {
          const result = await latest.current.send({ action: "read", repositoryKeys: latest.current.keys });
          if (!mounted.current) return;
          const { fleet } = result;
          if (result.ok && fleet) setState({ view: fleet });
          else setState((prev) => ({ ...prev, error: result.detail ?? "Could not read the machines." }));
        } catch (cause) {
          if (!mounted.current) return;
          setState((prev) => ({ ...prev, error: failure(cause) }));
        }
      } while (again.current);
      setLoading(false);
    };
    reading.current = read().finally(() => {
      reading.current = undefined;
    });
    return reading.current;
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    void refresh();
  }, [keys, refresh]);

  useEffect(() => {
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const run = useCallback<RunFleetCommand>(async (command) => {
    let result: FactoryFleetCommandResult;
    try {
      result = await latest.current.send(command);
    } catch (cause) {
      result = { ok: false, detail: failure(cause) };
    }
    await refresh();
    return result;
  }, [refresh]);

  return { ...state, loading, refresh, run };
}
