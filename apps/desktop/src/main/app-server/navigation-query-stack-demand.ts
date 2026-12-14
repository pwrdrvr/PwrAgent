import { isThreadLinkNavigationQuery, type NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";

export function navigationQueryShowsStacks(
  query: NavigationQueryRequest["query"],
  consumer?: NavigationQueryRequest["consumer"],
): boolean {
  // Search, the jump palette, settings/maintenance, and settled-only queries
  // never display stack badges (settled threads are excluded from stack
  // projection altogether).
  if (
    consumer === "search"
    || consumer === "mentions"
    || consumer === "settings"
    || isThreadLinkNavigationQuery({ query, consumer })
    || (query.kind === "directory" && query.settled === "only")
  ) return false;
  return query.kind === "lens" || query.kind === "directory" || query.kind === "children"
    || query.kind === "exact" || query.kind === "search" || query.kind === "star-map";
}
