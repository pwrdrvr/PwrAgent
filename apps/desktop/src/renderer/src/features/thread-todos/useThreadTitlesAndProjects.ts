import { useMemo } from "react";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { threadInboxProject, type InboxThreadProject } from "./inbox-project";

/** The title and the project of each thread the window has loaded, by thread key. */
export function useThreadTitlesAndProjects(threads: readonly NavigationThreadSummary[]) {
  return useMemo(() => {
    const titles = new Map<string, string>();
    const projects = new Map<string, InboxThreadProject>();
    for (const thread of threads) {
      const key = threadSummaryIdentityKey(thread);
      titles.set(key, thread.title);
      const project = threadInboxProject(thread);
      if (project) projects.set(key, project);
    }
    return { titles, projects };
  }, [threads]);
}
