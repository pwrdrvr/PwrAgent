import { useRef, useState } from "react";
import type { FactoryFleetCommand, FactoryFleetCommandResult } from "@pwragent/shared/factory-fleet";
import { useUnsavedSettingsChanges } from "../settings/UnsavedSettingsChanges";
import type { SettingsDraft } from "../settings/useSettingsDraft";
import type { FactoryFleetSource } from "./useFactoryFleet";

type DraftValue = string | number | boolean;

/** The saving half shared by the three machine forms. */
export function useFactoryFleetForm<T extends Record<string, DraftValue>>(params: {
  label: string;
  draft: SettingsDraft<T>;
  /** Names the saved version on screen. */
  version: string;
  run: FactoryFleetSource["run"];
  /** The command for the values on screen, or why they cannot be saved. */
  command: () => FactoryFleetCommand | string;
}): {
  busy: boolean;
  error?: string;
  result?: FactoryFleetCommandResult;
  /** The saved version is not the one the operator started from. */
  changedElsewhere: boolean;
  save: () => Promise<boolean>;
  submit: (command: FactoryFleetCommand) => Promise<boolean>;
  discard: () => void;
} {
  const { draft, version, run } = params;
  const [base, setBase] = useState(version);
  if (!draft.dirty && base !== version) setBase(version);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<FactoryFleetCommandResult>();

  const submit = async (command: FactoryFleetCommand): Promise<boolean> => {
    if (saving.current) return false;
    saving.current = true;
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const answer = await run(command);
      setResult(answer);
      if (answer.ok) draft.discard();
      else setError(answer.detail ?? "The change was not saved.");
      return answer.ok;
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const save = async () => {
    const command = params.command();
    if (typeof command === "string") {
      setError(command);
      return false;
    }
    return submit(command);
  };
  const discard = () => {
    setError(undefined);
    draft.discard();
  };

  useUnsavedSettingsChanges(draft.dirty || busy
    ? { label: params.label, save, discard, isSaving: () => saving.current }
    : undefined);

  return {
    busy,
    error,
    result,
    changedElsewhere: draft.dirty && !busy && base !== version,
    save,
    submit,
    discard,
  };
}
