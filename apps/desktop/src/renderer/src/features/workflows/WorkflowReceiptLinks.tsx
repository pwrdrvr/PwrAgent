import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { PromptCommandResult, PromptSelection } from "@pwragent/shared/prompt-template";
import type { WorkflowDesktopRequest, WorkflowRunInfo, WorkflowTaskDetail } from "@pwragent/shared/workflow-setup";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { PromptRevisionDetails } from "../saved-prompts/PromptRevisionDetails";
import { hasScriptWorkbench, openScriptWorkbench, subscribeScriptWorkbenchAvailability } from "../scripts/open-script-workbench";
import { originLinks, type ReceiptStep } from "./receipt-links";

type Actor = NonNullable<WorkflowDesktopRequest["actor"]>;
export type OpenTurn = (turn: NonNullable<WorkflowTaskDetail["turn"]>) => void;
export const ReceiptNavigation = createContext<{
  actor: Actor;
  runId: string;
  openTurn?: OpenTurn;
  openRun: (id: string) => void;
  openStep: (seq: number) => void;
  prompt?: DesktopApi["factoryPrompt"];
  authorize: () => Promise<void>;
} | undefined>(undefined);

export function Identity({ label, value, children }: { label: string; value: string; children?: ReactNode }) {
  const [result, setResult] = useState("");
  return <div className="wf-identity">
    <span>{label}</span>
    <code>{value}</code>
    <div>
      <button type="button" aria-label={"Copy " + label} onClick={event => {
        const button = event.currentTarget;
        void copyText(value).then(() => setResult("Copied"), () => setResult("Select the text to copy"));
        if (document.activeElement === document.body) button.focus();
      }}>Copy</button>
      {children}
      {result && <span role="status">{result}</span>}
    </div>
  </div>;
}

// Resolve through the current owner only on demand. Unmounting the row
// (paging, switching attempts or changing Agent) invalidates a pending jump.
export function ReceiptAction({ label, resolve }: {
  label: string; resolve: () => Promise<() => void>;
}) {
  const [state, setState] = useState<"busy" | "failed">();
  const live = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  return <>
    <button type="button" aria-disabled={state === "busy"} onClick={async () => {
      if (state === "busy") return;
      setState("busy");
      try {
        const open = await resolve();
        if (live.current) { setState(undefined); open(); }
      } catch {
        if (live.current) setState("failed");
      }
    }}>{label}</button>
    {state === "failed" && <small role="status">Unavailable. Check access or refresh this receipt.</small>}
  </>;
}

export function RunIdentity({ label, id }: { label: string; id: string }) {
  const nav = useContext(ReceiptNavigation);
  return <Identity label={label} value={id}>
    {nav && id !== nav.runId && <button type="button" onClick={() => nav.openRun(id)}>Open run</button>}
  </Identity>;
}

export function RunLinks({ run, headSha, onOpenFactory }: {
  run: WorkflowRunInfo; headSha?: string; onOpenFactory?: (prKey: string) => void;
}) {
  const prKey = run.prKey;
  const nav = useContext(ReceiptNavigation);
  const links = originLinks(run);
  return <>
    <Identity label="Run ID" value={run.id}>
      {run.attempt && <span>Attempt {run.attempt}</span>}
    </Identity>
    {nav && run.activeChild?.seq && <button type="button" onClick={() => nav.openStep(run.activeChild!.seq!)}>
      Show child step #{run.activeChild.seq}
    </button>}
    {nav && <Identity label="Run owner" value={nav.actor.backend + ":" + nav.actor.threadId} />}
    {run.prKey && <>
      <Identity label="Pull request" value={run.prKey}>
        {links && nav && onOpenFactory && prKey?.startsWith("github.com/") && <ReceiptAction label="Open in Factory" resolve={async () => {
          await nav.authorize();
          return () => onOpenFactory(prKey);
        }} />}
        {links && nav && <ReceiptAction label="Open PR" resolve={async () => {
          await nav.authorize();
          return () => openExternalUrl(links.pr);
        }} />}
      </Identity>
      {!links && <small>Forge link unavailable for this PR identity.</small>}
      {run.prOwner && <Identity label="PR owner" value={run.prOwner.backend + ":" + run.prOwner.threadId} />}
      {run.headSha ? <Identity label="Recorded head" value={run.headSha}>
        {links?.head && nav && <ReceiptAction label="Open commit" resolve={async () => {
          await nav.authorize();
          return () => openExternalUrl(links.head!);
        }} />}
      </Identity> : <small>Head was not recorded for this run.</small>}
      {headSha && run.headSha && headSha.toLowerCase() !== run.headSha.toLowerCase()
        && <small role="status">The PR rail showed a different head when you opened these runs.</small>}
      {run.feedbackRevision && <Identity label="Feedback revision" value={run.feedbackRevision} />}
    </>}
    {run.retryOf && <RunIdentity label="Retry of" id={run.retryOf} />}
  </>;
}

export function PromptLink({ selection }: { selection: PromptSelection }) {
  const nav = useContext(ReceiptNavigation);
  const [result, setResult] = useState<PromptCommandResult>();
  const { key, scope, version, project } = selection;
  return <>
    <small>{key} · {scope} · {version}</small>
    {project && <Identity label="Prompt project" value={project} />}
    <Identity label="Prompt revision" value={version}>
      {scope === "repository" && !project ? <small>Project was not recorded.</small>
        : nav?.prompt && <ReceiptAction label="Inspect revision" resolve={async () => {
          setResult(undefined);
          await nav.authorize();
          const saved = await nav.prompt!({ action: "get", actor: nav.actor, project, args: { name: key, scope, version } });
          if (!("version" in saved) || saved.version !== version
            || !(scope === "builtin" ? "scope" in saved && saved.scope === scope && saved.name === key
              : "snapshot" in saved && saved.snapshot)) throw new Error("Missing revision");
          return () => setResult(saved);
        }} />}
    </Identity>
    {result && "snapshot" in result && result.snapshot && <>
      <small>Used by this run · {result.author} · {result.reason}</small>
      <PromptRevisionDetails version={version} snapshot={result.snapshot} />
    </>}
    {result && "body" in result && <PromptRevisionDetails version={version} snapshot={result} />}
  </>;
}

export function ScriptLink({ script }: { script: NonNullable<ReceiptStep["script"]> }) {
  const nav = useContext(ReceiptNavigation);
  const available = useSyncExternalStore(subscribeScriptWorkbenchAvailability, hasScriptWorkbench);
  const { slug, scope, version, revision, sourceHash } = script;
  return <>
    <strong>{slug} · {scope ?? "Unknown scope"}{version && " · v" + version}</strong>
    <Identity label="Script revision" value={revision}>
      {!available ? <small>Workbench unavailable in this window.</small>
        : nav && /^[a-f0-9]{64}$/.test(revision) ? <ReceiptAction label="Open in workbench" resolve={async () => {
        await nav.authorize();
        return () => {
          if (!openScriptWorkbench({ scriptId: slug, version, scope, digest: revision, sourceHash, actor: nav.actor })) {
            throw new Error("Workbench unavailable");
          }
        };
      }} /> : <small>Exact script pin unavailable.</small>}
    </Identity>
    {sourceHash && <Identity label="Source digest" value={sourceHash} />}
  </>;
}
