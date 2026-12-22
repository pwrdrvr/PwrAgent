import type { FactoryPromptSnippet } from "@pwragent/shared/factory-workflow";
import { useEffect, useId, useMemo, useState } from "react";
import { CloseIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";
import { useUnsavedSettingsGuard } from "../settings/UnsavedSettingsChanges";
import { FactoryLaunchSetup } from "./FactoryLaunchSetup";
import "./factory-guided-setup.css";
import "./factory-launch.css";

/** Factory's own project form, opened from the request that needs it. */
export default function SetupProjectDialog({ api, projectKey, label, path, onSaved, onOpenSettings, onClose }: {
  api: DesktopApi;
  projectKey: string;
  label: string;
  path: string;
  onSaved: () => void;
  onOpenSettings: (section: "git", focus: string) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const guard = useUnsavedSettingsGuard();
  const close = () => guard.confirmLeave(onClose);
  const dialogRef = useModalDialog<HTMLDivElement>({ onClose: close });
  const [snippets, setSnippets] = useState<FactoryPromptSnippet[]>([]);
  useEffect(() => {
    let live = true;
    void api.readFactoryWorkflowLibrary?.().then((library) => {
      if (live) setSnippets(library.snippets);
    }, () => {});
    return () => { live = false; };
  }, [api]);
  const { confirmLeave } = guard;
  // Factory opens Settings through its own window. This dialog is already in the window that has them.
  const local = useMemo((): DesktopApi => ({
    ...api,
    openFactorySettings: async (request) => confirmLeave(() => {
      const recovery = "destination" in request && request.destination === "pr-automation";
      onClose();
      onOpenSettings("git", recovery ? "pull-request-automation" : "agent-forge-tools");
    }),
  }), [api, confirmLeave, onClose, onOpenSettings]);
  const projects = useMemo(() => [{ key: projectKey, label, path }], [label, path, projectKey]);
  return (
    <div className="setup-project-scrim" onMouseDown={(event) => {
      if (event.target === event.currentTarget) close();
    }}>
      <div ref={dialogRef} className="setup-project-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <header>
          <h2 id={titleId}>Models and costs</h2>
          <button type="button" className="button button--ghost persona-icon-button" aria-label="Close project setup"
            onClick={close}><CloseIcon size={15} /></button>
        </header>
        <div className="setup-project-dialog__body">
          {guard.provide(<FactoryLaunchSetup api={local} projects={projects} initialProjectKey={projectKey}
            items={[]} snippets={snippets} onSaved={onSaved}
            onPolicy={() => confirmLeave(() => { onClose(); void api.openFactoryWindow?.(); })} />)}
        </div>
      </div>
      {guard.dialog}
    </div>
  );
}
