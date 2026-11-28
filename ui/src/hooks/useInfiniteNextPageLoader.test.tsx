// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider, useInfiniteQuery } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useInfiniteNextPageLoader } from "./useInfiniteNextPageLoader";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE_SIZE = 2;
const QUERY_KEY = ["issues", "company-1", "infinite"] as const;

interface PendingRequest {
  offset: number;
  resolve: () => void;
}

let client: QueryClient;
let root: Root;
let host: HTMLDivElement;
let requests: PendingRequest[];
let useLoader: boolean;
let observed: {
  pageCount: number;
  isFetching: boolean;
  loadNextPage: () => void;
};

function page(offset: number) {
  return Array.from({ length: PAGE_SIZE }, (_, index) => ({ id: `issue-${offset + index}` }));
}

function Harness() {
  const query = useInfiniteQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ pageParam }) => new Promise<Array<{ id: string }>>((resolve) => {
      requests.push({ offset: pageParam, resolve: () => resolve(page(pageParam)) });
    }),
    initialPageParam: 0,
    getNextPageParam: (_lastPage, _allPages, lastPageParam) => lastPageParam + PAGE_SIZE,
  });
  const loader = useInfiniteNextPageLoader({
    queryKey: QUERY_KEY,
    hasNextPage: query.hasNextPage,
    isFetching: query.isFetching,
    isFetchingNextPage: query.isFetchingNextPage,
    fetchNextPage: query.fetchNextPage,
  });
  observed = {
    pageCount: query.data?.pages.length ?? 0,
    isFetching: query.isFetching,
    loadNextPage: useLoader
      ? loader
      : () => void query.fetchNextPage({ cancelRefetch: false }),
  };
  return null;
}

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function resolveRequests() {
  while (requests.length > 0) {
    const pending = requests.splice(0);
    await act(async () => {
      pending.forEach((request) => request.resolve());
    });
    await flush();
  }
}

async function renderLoadedFirstPage() {
  await act(async () => {
    root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>);
  });
  await flush();
  await resolveRequests();
  expect(observed.pageCount).toBe(1);
}

async function startLiveUpdateRefetch() {
  await act(async () => {
    void client.invalidateQueries({ queryKey: ["issues", "company-1"] });
  });
  await flush();
  expect(observed.isFetching).toBe(true);
  expect(requests.map((request) => request.offset)).toEqual([0]);
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  host = document.createElement("div");
  root = createRoot(host);
  requests = [];
  useLoader = true;
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
    client.clear();
  });
  requests.forEach((request) => request.resolve());
  host.remove();
  vi.restoreAllMocks();
});

describe("useInfiniteNextPageLoader", () => {
  it("drops the next page when fetchNextPage is called during a refetch (baseline)", async () => {
    useLoader = false;
    await renderLoadedFirstPage();
    await startLiveUpdateRefetch();

    await act(async () => observed.loadNextPage());
    await resolveRequests();

    expect(observed.pageCount).toBe(1);
  });

  it("loads the next page after a live-update refetch settles", async () => {
    await renderLoadedFirstPage();
    await startLiveUpdateRefetch();

    await act(async () => observed.loadNextPage());
    expect(requests.map((request) => request.offset)).toEqual([0]);

    await resolveRequests();

    expect(observed.pageCount).toBe(2);
    expect(observed.isFetching).toBe(false);
  });

  it("loads the next page right away when the query is idle", async () => {
    await renderLoadedFirstPage();

    await act(async () => observed.loadNextPage());
    await flush();
    expect(requests.map((request) => request.offset)).toEqual([PAGE_SIZE]);

    await resolveRequests();
    expect(observed.pageCount).toBe(2);
  });

  it("requests one page when called repeatedly while a page is in flight", async () => {
    await renderLoadedFirstPage();

    await act(async () => {
      observed.loadNextPage();
      observed.loadNextPage();
    });
    await flush();
    await act(async () => observed.loadNextPage());
    await flush();

    expect(requests.map((request) => request.offset)).toEqual([PAGE_SIZE]);
    await resolveRequests();
    expect(observed.pageCount).toBe(2);
  });
});
