import type { PromptTemplate } from "@pwragent/shared/prompt-template";

export function PromptRevisionDetails({ version, snapshot }: { version: string; snapshot: PromptTemplate }) {
  return <>
    <strong>Revision <code>{version}</code></strong>
    <pre>{snapshot.body}</pre>
    <pre>{JSON.stringify(snapshot.variables ?? [], null, 2)}</pre>
  </>;
}
