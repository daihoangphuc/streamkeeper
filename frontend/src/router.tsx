import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";

import { RoutePageSkeleton } from "./components/page-skeleton";
import { routeTree } from "./routeTree.gen";
import { setGlobalQueryClient } from "./lib/queries";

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
    scrollRestoration: true,
    defaultPreload: "intent",
    defaultPendingComponent: RoutePageSkeleton,
    defaultPendingMs: 220,
    defaultPendingMinMs: 200,
  });
};

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
