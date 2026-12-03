import { isThreadLinkNavigationQuery, type NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";

export function navigationQueryShowsStacks(
  query: NavigationQueryRequest["query"],
  consumer?: NavigationQueryRequest["consumer"],
): boolean {
  // Search and the jump palette use these rows to locate a thread. Its
  // destination reads stack membership through the navigation display path.
  if (consumer === "search" || consumer === "mentions" || isThreadLinkNavigationQuery({ query, consumer })) return false;
  return query.kind === "lens" || query.kind === "directory" || query.kind === "children"
    || query.kind === "exact" || query.kind === "search" || query.kind === "star-map";
}
