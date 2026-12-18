import { lazy, Suspense, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { DesktopApi } from "../../lib/desktop-api";
import { subscribeScriptWorkbench, type ScriptWorkbenchPin } from "./open-script-workbench";

const Workbench = lazy(() => import("./ScriptWorkbench"));

export function ScriptWorkbenchHost({ desktopApi }: { desktopApi: DesktopApi }) {
  const [open, setOpen] = useState<{ pin?: ScriptWorkbenchPin }>();
  useEffect(() => subscribeScriptWorkbench(pin => setOpen(current => current ?? { pin })), []);
  return open && desktopApi.scriptWorkbench ? createPortal(
    <Suspense fallback={null}>
      <Workbench desktopApi={desktopApi} api={desktopApi.scriptWorkbench} pin={open.pin} close={() => setOpen(undefined)} />
    </Suspense>, document.body,
  ) : null;
}
