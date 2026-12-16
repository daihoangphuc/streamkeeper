import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";

import { RoutePageSkeleton } from "./components/page-skeleton";
import { routeTree } from "./routeTree.gen";
import { setGlobalQueryClient } from "./lib/query-client";

export const getRouter = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnWindowFocus: false,
        retry: 1,
        staleTime: 30000,
        gcTime: 600000,
      },
    },
  });

  setGlobalQueryClient(queryClient);

  return createRouter({
    routeTree,
    context: { queryClient },
    Wrap: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
    scrollRestoration: true,
    scrollRestorationBehavior: "instant",
    scrollToTopSelectors: ["#main-content"],
    defaultPreload: "intent",
    defaultPreloadDelay: 150,
    defaultPendingComponent: RoutePageSkeleton,
    defaultPendingMs: 600,
    defaultPendingMinMs: 0,
  });
};

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
