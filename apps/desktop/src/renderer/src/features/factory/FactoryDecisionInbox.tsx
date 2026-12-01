import { useEffect, useMemo, useState } from "react";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { EXPLICIT_REVIEW_PULL_REQUEST_URL } from "@pwragent/shared/pull-request-review";
import { isToolManagedWorktreePath } from "@pwragent/shared/worktree-paths";
import type { DesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { formatRelativeTime } from "../navigation/thread-time";
import { onFactoryHandoffsChanged, readFactoryHandoffs } from "./factory-handoffs";

export function FactoryDecisionInbox(props: {
  projectKey: string;
  list: NonNullable<DesktopApi["listThreadTodos"]>;
  openThread: (ref: string) => Promise<void>;
}) {
  const [refresh, setRefresh] = useState(0);
  const [todos, setTodos] = useState<ThreadTodo[]>();
  const [error, setError] = useState("");
  const [handoffs, setHandoffs] = useState(readFactoryHandoffs);
  const { list, projectKey } = props;
  const recent = useMemo(() => handoffs.filter((item) => item.projectKey === projectKey), [handoffs, projectKey]);
  const cards = useMemo(() => {
    const threads = new Set(recent.map((item) => item.threadRef));
    const prs = new Set(recent.map((item) => item.prUrl));
    return todos?.filter((card) => {
      if (card.federationTarget) return false;
      if (card.targetProject) return card.targetProject.key === projectKey;
      if (card.sourceProject?.key === projectKey) return true;
      // A new worktree can file its card under its own checkout. Recover the project
      // from this operator's accepted handoff while respecting explicit destinations.
      if (!threads.has(buildThreadUrl(card))) return false;
      if (card.action?.type === "merge_pull_request") return prs.has(card.action.pullRequest);
      return !card.sourceProject || isToolManagedWorktreePath(card.sourceProject.path);
    });
  }, [projectKey, recent, todos]);
  useEffect(() => onFactoryHandoffsChanged(() => setHandoffs(readFactoryHandoffs())), []);
  useEffect(() => {
    let active = true;
    setError("");
    void list({ status: "open" }).then((result) => {
      if (!active) return;
      setTodos(result.todos);
      setError(result.errors?.join(" · ") ?? "");
    }, (cause: unknown) => {
      if (active) setError(cause instanceof Error ? cause.message : "Could not load project to-dos");
    });
    const reload = () => setRefresh((value) => value + 1);
    window.addEventListener("focus", reload);
    return () => {
      active = false;
      window.removeEventListener("focus", reload);
    };
  }, [list, projectKey, refresh]);

  return (
    <section className="factory-preparation" aria-label="Project to-dos">
      {error ? <p role="alert" className="factory-warning">{error}</p> : null}
      {cards?.length ? (
        <ul className="factory-decision-list">
          {cards.map((card) => {
            const pr = card.action?.type === "merge_pull_request" && EXPLICIT_REVIEW_PULL_REQUEST_URL.exec(card.action.pullRequest);
            return (
              <li key={card.id}>
                <strong>{card.title}</strong>
                {card.detail ? <p>{card.detail}</p> : null}
                {pr ? <button type="button" className="button button--secondary" onClick={() => openExternalUrl(pr[0])}>
                  View PR #{pr[4]} on GitHub
                </button> : null}
                <button type="button" className="button button--secondary" onClick={() => {
                  void props.openThread(buildThreadUrl(card)).catch((cause: unknown) =>
                    setError(cause instanceof Error ? cause.message : "Could not open thread"));
                }}>Open thread</button>
              </li>
            );
          })}
        </ul>
      ) : !error ? <p role="status">{cards ? "No open to-dos for this project." : "Reading project to-dos…"}</p> : null}
      <button type="button" className="button button--secondary" onClick={() => setRefresh((value) => value + 1)}>Refresh to-dos</button>
      {recent.length ? <section aria-label="Recent handoffs">
        <h3>Recent handoffs</h3>
        <ul className="factory-decision-list">
          {recent.map((item) => (
            <li key={item.prUrl}>
              <button type="button" className="button button--secondary" onClick={() => {
                void props.openThread(item.threadRef).catch((cause: unknown) =>
                  setError(cause instanceof Error ? cause.message : "Could not open thread"));
              }}>Open thread for #{item.number}{item.title ? ` · ${item.title}` : ""}</button>{" "}
              <time className="factory-context" dateTime={new Date(item.acceptedAt).toISOString()}>{formatRelativeTime(item.acceptedAt)}</time>
            </li>
          ))}
        </ul>
      </section> : null}
    </section>
  );
}
