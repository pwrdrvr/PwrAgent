import { randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import type {
  FactoryUiCommandInput,
  FactoryUiCommandResult,
  FocusFactoryItemToolData,
  PwrAgentFactoryResponse,
} from "@pwragent/shared/contracts/factory-tools";
import { FACTORY_UI_COMMAND_CHANNEL } from "../../shared/ipc";
import { factoryWindowWebContents, showFactoryWindow } from "./factory-window";
import { observeOperatorFocus } from "./native-voice/operator-focus-registry";

export const FACTORY_UI_COMMAND_TIMEOUT_MS = 15_000;
const FACTORY_WINDOW_READY_TIMEOUT_MS = 5_000;

type Pending = {
  webContentsId: number;
  settle: (response: PwrAgentFactoryResponse<FocusFactoryItemToolData>) => void;
};

const pending = new Map<string, Pending>();

export type FactoryUiCommandDeps = {
  webContents?: () => WebContents | undefined;
  openWindow?: () => void;
  observeFocus?: typeof observeOperatorFocus;
  timeoutMs?: number;
  readyTimeoutMs?: number;
  newRequestId?: () => string;
};

async function waitForFactoryWindow(
  deps: FactoryUiCommandDeps,
): Promise<WebContents | undefined> {
  const getWebContents = deps.webContents ?? factoryWindowWebContents;
  const existing = getWebContents();
  if (existing && !existing.isDestroyed()) {
    return existing;
  }
  const open = deps.openWindow ?? (() => showFactoryWindow({}));
  try {
    open();
  } catch {
    return undefined;
  }
  const opened = getWebContents();
  if (!opened || opened.isDestroyed()) return undefined;
  const observe = deps.observeFocus ?? observeOperatorFocus;
  const readyTimeoutMs = deps.readyTimeoutMs ?? FACTORY_WINDOW_READY_TIMEOUT_MS;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      opened.removeListener("destroyed", done);
      resolve();
    };
    const unsubscribe = observe((entry) => {
      if (entry.webContents.id === opened.id && entry.focus.view === "factory") {
        done();
      }
    });
    const timer = setTimeout(done, readyTimeoutMs);
    opened.once("destroyed", done);
  });
  return opened.isDestroyed() ? undefined : opened;
}

/**
 * Sends a UI navigation command to the Factory window and awaits its single
 * verified answer. Mirrors `star-map-command-bus.ts` so a voice/agent turn
 * never hangs if the window closes or times out.
 */
export async function sendFactoryUiCommand(
  command: FactoryUiCommandInput,
  deps: FactoryUiCommandDeps = {},
): Promise<PwrAgentFactoryResponse<FocusFactoryItemToolData> | undefined> {
  const webContents = await waitForFactoryWindow(deps);
  if (!webContents || webContents.isDestroyed()) return undefined;
  const requestId = (deps.newRequestId ?? randomUUID)();
  const timeoutMs = deps.timeoutMs ?? FACTORY_UI_COMMAND_TIMEOUT_MS;
  return await new Promise<PwrAgentFactoryResponse<FocusFactoryItemToolData>>((resolve) => {
    const settle = (response: PwrAgentFactoryResponse<FocusFactoryItemToolData>): void => {
      if (pending.get(requestId)?.settle !== settle) return;
      pending.delete(requestId);
      clearTimeout(timer);
      webContents.removeListener("destroyed", onDestroyed);
      resolve(response);
    };
    const onDestroyed = (): void => {
      settle({
        ok: false,
        error: {
          code: "factory_not_open",
          message: "The Factory window closed before it answered.",
        },
      });
    };
    const timer = setTimeout(() => {
      settle({
        ok: false,
        error: {
          code: "navigation_timeout",
          message: `The Factory window did not answer within ${Math.round(timeoutMs / 1000)} seconds.`,
        },
      });
    }, timeoutMs);
    pending.set(requestId, {
      webContentsId: webContents.id,
      settle,
    });
    webContents.once("destroyed", onDestroyed);
    webContents.send(FACTORY_UI_COMMAND_CHANNEL, { ...command, requestId });
  });
}

/**
 * Delivers FactoryWindow's answer. Only the WebContents that received the
 * command may settle it.
 */
export function resolveFactoryUiCommand(params: {
  senderId: number;
  result: FactoryUiCommandResult;
}): boolean {
  const entry = pending.get(params.result.requestId);
  if (!entry || entry.webContentsId !== params.senderId) return false;
  entry.settle(params.result.response);
  return true;
}

/** Test seam: clear all pending Factory UI commands. */
export function resetFactoryCommandBus(): void {
  pending.clear();
}
