import { useMemo } from "react";
import type { DreamingActor } from "@pwragent/shared/automation-savings";
import type { DesktopApi } from "../../lib/desktop-api";
import { useNavigationQueryResource } from "../../lib/useNavigationQueryResource";

type DreamingAgent = { actor: DreamingActor; label: string };

/** Local Full Access Agents, from the owner's paged inventory, read only while a choice is needed. */
export function useDreamingAgents(desktopApi: DesktopApi | undefined, active: boolean) {
  const inventory = useNavigationQueryResource({
    desktopApi,
    active,
    request: desktopApi?.getNavigationQueryPage ? {
      protocol: 2,
      consumer: "settings",
      query: { kind: "messaging-threads", agentOnly: true },
      pageSize: 100,
    } : undefined,
  });
  const page = inventory.state?.page;
  const agents = useMemo<DreamingAgent[]>(() => (page?.entries ?? []).flatMap(({ row }) =>
    row.agent && !row.federation && row.executionMode === "full-access"
      ? [{ actor: { backend: row.source, threadId: row.id }, label: row.agent.name || row.title }]
      : []), [page]);
  return {
    agents, refresh: inventory.refresh, error: inventory.state?.error,
    loadMore: active && page?.nextCursor ? inventory.loadMore : undefined,
    loading: active && Boolean(desktopApi?.getNavigationQueryPage)
      && (inventory.loading || (!page && !inventory.state?.error)),
  };
}
