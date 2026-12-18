import { createContext, useContext } from "react";

export type TranscriptRunInTerminalHandler = (
  command: string,
  options?: { cwd?: string },
) => void;

export const TranscriptTerminalActionContext = createContext<
  TranscriptRunInTerminalHandler | undefined
>(undefined);

export function useTranscriptRunInTerminal(): TranscriptRunInTerminalHandler | undefined {
  return useContext(TranscriptTerminalActionContext);
}
