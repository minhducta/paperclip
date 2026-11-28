import { useCallback, useEffect, useRef } from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";

interface InfiniteNextPageLoaderOptions {
  queryKey: QueryKey;
  hasNextPage: boolean;
  isFetching: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: (options?: { cancelRefetch?: boolean }) => Promise<unknown>;
}

/**
 * Returns a "load the next page" callback that is not lost to a refetch.
 *
 * `fetchNextPage({ cancelRefetch: false })` resolves with the in-flight fetch
 * instead of requesting a new page while the query is refetching. Live updates
 * invalidate busy lists every few seconds, so callers that fire once (auto-fill
 * of a short filtered list) would stall. A request made during a refetch is
 * queued and replayed once the refetch settles; the refetch itself is kept so
 * the loaded pages stay fresh.
 */
export function useInfiniteNextPageLoader({
  queryKey,
  hasNextPage,
  isFetching,
  isFetchingNextPage,
  fetchNextPage,
}: InfiniteNextPageLoaderOptions) {
  const queryClient = useQueryClient();
  const inFlightRef = useRef(false);
  const pendingRef = useRef(false);

  const requestNextPage = useCallback(() => {
    inFlightRef.current = true;
    void fetchNextPage({ cancelRefetch: false }).finally(() => {
      inFlightRef.current = false;
    });
  }, [fetchNextPage]);

  const loadNextPage = useCallback(() => {
    if (!hasNextPage || isFetchingNextPage || inFlightRef.current) return;
    // Read the live state: a refetch may have started after the last render.
    const refetching = isFetching || queryClient.getQueryState(queryKey)?.fetchStatus === "fetching";
    if (refetching) {
      pendingRef.current = true;
      return;
    }
    requestNextPage();
  }, [hasNextPage, isFetching, isFetchingNextPage, queryClient, queryKey, requestNextPage]);

  useEffect(() => {
    if (isFetching || !pendingRef.current) return;
    pendingRef.current = false;
    if (hasNextPage && !inFlightRef.current) requestNextPage();
  }, [hasNextPage, isFetching, requestNextPage]);

  return loadNextPage;
}
