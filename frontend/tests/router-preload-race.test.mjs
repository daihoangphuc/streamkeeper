// Regression: TanStack Router preload must not crash when a navigation commits
// while a code-split route preload is still awaiting its component chunk.
// Old @tanstack/router-core 1.171.x threw:
//   TypeError: Cannot read properties of undefined (reading '_nonReactive')
//   at loadRouteMatch ... at RouterCore.preloadRoute
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";

await test("route preload in flight survives a concurrent navigation commit", async () => {
  const rootRoute = createRootRoute();
  function RouteA() {
    return null;
  }
  function RouteB() {
    return null;
  }
  // Mirror the Vite autoCodeSplitting output (`lazyRouteComponent(...).preload`):
  // route A resolves immediately; route B's chunk is still in flight while the
  // next navigation commits, which used to prune B's cached match mid-preload.
  RouteA.preload = () => Promise.resolve();
  RouteB.preload = () => new Promise((resolve) => setTimeout(resolve, 50));

  const routeTree = rootRoute.addChildren([
    createRoute({ getParentRoute: () => rootRoute, path: "/a", component: RouteA }),
    createRoute({ getParentRoute: () => rootRoute, path: "/b", component: RouteB }),
  ]);
  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/a"] }),
    defaultPreload: "intent",
  });
  await router.load();

  const originalError = console.error;
  const loggedErrors = [];
  console.error = (...args) => {
    loggedErrors.push(args);
  };
  try {
    const preloadPromise = router.preloadRoute({ to: "/b" });
    const loadPromise = router.load();
    const [preloadResult, loadResult] = await Promise.allSettled([preloadPromise, loadPromise]);
    assert.equal(preloadResult.status, "fulfilled");
    assert.equal(loadResult.status, "fulfilled");
    assert.equal(
      loggedErrors.length,
      0,
      `preload race must not log errors: ${loggedErrors
        .map((args) => args.map(String).join(" "))
        .join(" | ")}`,
    );
  } finally {
    console.error = originalError;
  }
});
