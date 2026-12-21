// Regressions for granular in-place UI updates (no F5-like full-page wipes,
// no scroll jumps on in-page filter sync, scoped SSE invalidation, referential
// stability of untouched cached rows, and zero thumbnail shimmer on URL rotation).
// Run with: npm test (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { QueryClient } from "@tanstack/react-query";

await test("granular in-place updates & surgical cache patching regressions", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..");
  const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");
  fs.mkdirSync(probeDir, { recursive: true });

  const probeFiles = [];
  function writeProbe(name, tsSource) {
    const js = ts.transpileModule(tsSource, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const file = path.resolve(probeDir, name);
    fs.writeFileSync(file, js);
    probeFiles.push(file);
    return file;
  }

  try {
    // 1) Transpile query-client.ts & live-cache-patch.ts for direct behavioral tests.
    const queryClientSrc = fs.readFileSync(path.resolve(root, "src/lib/query-client.ts"), "utf8");
    const queryClientProbe = writeProbe("__granular_query_client.mjs", queryClientSrc);

    const qkStub = `
export const qk = {
  currentUser: () => ["current-user-profile"],
  targets: () => ["targets"],
  target: (id, userId) => (userId ? ["target", id, userId] : ["target", id]),
  recording: (id) => ["recording", id],
  overviewLive: () => ["overview-live"],
  overviewBilling: () => ["overview-billing"],
  workerNodes: () => ["worker-nodes"],
  workerNodeDetail: (id) => ["worker-node-detail", id],
  proxies: () => ["proxy-pool"],
  webhooks: () => ["webhooks"],
};
`;
    const qkProbe = writeProbe("__granular_qk_stub.mjs", qkStub);

    const patchSrc = fs
      .readFileSync(path.resolve(root, "src/lib/live-cache-patch.ts"), "utf8")
      .replace(`from "@/lib/queries"`, `from "${pathToFileURL(qkProbe).href}"`);
    const patchProbe = writeProbe("__granular_live_cache_patch.mjs", patchSrc);

    const qcMod = await import(pathToFileURL(queryClientProbe).href);
    const patchMod = await import(pathToFileURL(patchProbe).href);

    // -----------------------------------------------------------------------
    // A) Scoped SSE invalidation matrix
    // -----------------------------------------------------------------------
    const { shouldInvalidateQuery } = qcMod;

    // Live status only refreshes overview-live + the specific target (and its paginated/sidebar recordings)
    const liveWanted = new Set(["overview-live", "target:t-1"]);
    assert.equal(shouldInvalidateQuery(["overview-live"], liveWanted), true);
    assert.equal(shouldInvalidateQuery(["target", "t-1"], liveWanted), true);
    assert.equal(shouldInvalidateQuery(["target", "t-1", "u-9"], liveWanted), true);
    assert.equal(shouldInvalidateQuery(["target-sessions", "t-1", 50], liveWanted), true);
    assert.equal(shouldInvalidateQuery(["target-recordings-page", "t-1", {}], liveWanted), true);
    assert.equal(shouldInvalidateQuery(["target-recordings-sidebar", "t-1"], liveWanted), true);
    assert.equal(shouldInvalidateQuery(["target", "t-2"], liveWanted), false);
    assert.equal(shouldInvalidateQuery(["target-sessions", "t-2", 50], liveWanted), false);
    assert.equal(shouldInvalidateQuery(["target-recordings-page", "t-2", {}], liveWanted), false);
    assert.equal(shouldInvalidateQuery(["target-recordings-sidebar", "t-2"], liveWanted), false);
    assert.equal(shouldInvalidateQuery(["targets"], liveWanted), false);
    assert.equal(shouldInvalidateQuery(["overview-storage", 14], liveWanted), false);
    assert.equal(shouldInvalidateQuery(["overview-billing"], liveWanted), false);
    assert.equal(shouldInvalidateQuery(["overview-recordings", 50], liveWanted), false);

    // recordings-list invalidates list views ONLY — never detail pages, players, or player sidebar
    const listWanted = new Set(["recordings-list"]);
    assert.equal(shouldInvalidateQuery(["recordings", { limit: 20 }], listWanted), true);
    assert.equal(shouldInvalidateQuery(["recordings-page", { limit: 24 }], listWanted), true);
    assert.equal(
      shouldInvalidateQuery(["admin-user-recordings-page", "u-1", {}], listWanted),
      true,
    );
    assert.equal(
      shouldInvalidateQuery(["target-recordings-page", "t-1", { offset: 0 }], listWanted),
      true,
    );
    assert.equal(shouldInvalidateQuery(["target-recordings-sidebar", "t-1"], listWanted), false);
    assert.equal(shouldInvalidateQuery(["recording", "r-1"], listWanted), false);
    assert.equal(shouldInvalidateQuery(["playback", "r-1"], listWanted), false);
    assert.equal(shouldInvalidateQuery(["recording-bundle", "r-1"], listWanted), false);

    // recording:<id> invalidates ONLY that recording detail
    const recOneWanted = new Set(["recording:r-1"]);
    assert.equal(shouldInvalidateQuery(["recording", "r-1"], recOneWanted), true);
    assert.equal(shouldInvalidateQuery(["recording", "r-2"], recOneWanted), false);
    assert.equal(shouldInvalidateQuery(["recordings-page", { limit: 24 }], recOneWanted), false);
    assert.equal(shouldInvalidateQuery(["playback", "r-1"], recOneWanted), false);

    // Broad "overview" still invalidates every overview-* slice on reconnect
    const overviewWanted = new Set(["overview"]);
    assert.equal(shouldInvalidateQuery(["overview-live"], overviewWanted), true);
    assert.equal(shouldInvalidateQuery(["overview-storage", 14], overviewWanted), true);
    assert.equal(shouldInvalidateQuery(["overview-billing"], overviewWanted), true);
    assert.equal(shouldInvalidateQuery(["overview-recordings", 50], overviewWanted), true);

    // -----------------------------------------------------------------------
    // B) Surgical cache patching preserves object references for untouched items
    // -----------------------------------------------------------------------
    const client = new QueryClient();

    // Targets: live toggle, pause/resume patch, prepend, remove
    const t1 = { id: "t-1", username: "alpha", is_live: false, status: "active" };
    const t2 = { id: "t-2", username: "beta", is_live: false, status: "active" };
    client.setQueryData(["targets"], [t1, t2]);
    client.setQueryData(["target", "t-1"], t1);
    client.setQueryData(["overview-live"], { sessions: [], liveCount: 0, recordingCount: 0 });
    client.setQueryData(["current-user-profile"], { id: "u-1", targets_used: 2 });

    patchMod.patchTargetLiveInCache(client, "t-1", true, "2026-12-16T00:00:00Z");
    const targetsAfterLive = client.getQueryData(["targets"]);
    assert.equal(targetsAfterLive[0].is_live, true);
    assert.equal(targetsAfterLive[0].last_live_at, "2026-12-16T00:00:00Z");
    assert.equal(targetsAfterLive[1], t2, "untouched target preserves exact reference");
    assert.equal(client.getQueryData(["overview-live"]).liveCount, 1);

    // Idempotent live event returns exact same array reference
    patchMod.patchTargetLiveInCache(client, "t-1", true, "2026-12-16T00:01:00Z");
    assert.equal(
      client.getQueryData(["targets"]),
      targetsAfterLive,
      "no-op live patch keeps exact array reference",
    );

    // Pause target t-1: t-2 untouched
    patchMod.patchTargetInCache(client, "t-1", { status: "paused" });
    const targetsAfterPause = client.getQueryData(["targets"]);
    assert.equal(targetsAfterPause[0].status, "paused");
    assert.equal(targetsAfterPause[1], t2, "untouched target keeps reference after status patch");
    assert.equal(client.getQueryData(["target", "t-1"]).status, "paused");

    // Overview scope=all target cache ["targets","all"] is patched alongside ["targets"]
    const scopedClient = new QueryClient();
    const scopedTarget = { id: "s-1", username: "scoped", is_live: false, status: "active" };
    scopedClient.setQueryData(["targets"], [scopedTarget]);
    scopedClient.setQueryData(["targets", "all"], [{ ...scopedTarget }]);
    scopedClient.setQueryData(["overview-live"], {
      sessions: [],
      liveCount: 0,
      recordingCount: 0,
    });
    scopedClient.setQueryData(["current-user-profile"], { id: "u-1", targets_used: 2 });
    patchMod.patchTargetLiveInCache(scopedClient, "s-1", true);
    assert.equal(scopedClient.getQueryData(["targets"])[0].is_live, true);
    assert.equal(scopedClient.getQueryData(["targets", "all"])[0].is_live, true);
    assert.equal(scopedClient.getQueryData(["overview-live"]).liveCount, 1);
    patchMod.patchTargetInCache(scopedClient, "s-1", { status: "paused" });
    assert.equal(scopedClient.getQueryData(["targets"])[0].status, "paused");
    assert.equal(scopedClient.getQueryData(["targets", "all"])[0].status, "paused");
    patchMod.removeTargetsFromCache(scopedClient, ["s-1"]);
    assert.deepEqual(scopedClient.getQueryData(["targets"]), []);
    assert.deepEqual(scopedClient.getQueryData(["targets", "all"]), []);
    assert.equal(
      scopedClient.getQueryData(["current-user-profile"]).targets_used,
      1,
      "removing the same target from both caches decrements quota only once",
    );

    // Prepend new target t-3 updates quota counter
    const t3 = { id: "t-3", username: "gamma", is_live: false, status: "active" };
    patchMod.prependTargetInCache(client, t3);
    assert.equal(client.getQueryData(["targets"]).length, 3);
    assert.deepEqual(client.getQueryData(["targets"])[0], t3);
    assert.equal(client.getQueryData(["current-user-profile"]).targets_used, 3);

    // Remove t-1 leaves t-3 (exact ref at index 0) and t-2 & decrements targets_used
    const headBeforeRemove = client.getQueryData(["targets"])[0];
    patchMod.removeTargetsFromCache(client, ["t-1"]);
    const targetsAfterRemove = client.getQueryData(["targets"]);
    assert.deepEqual(
      targetsAfterRemove.map((x) => x.id),
      ["t-3", "t-2"],
    );
    assert.equal(targetsAfterRemove[0], headBeforeRemove, "earlier item keeps exact reference");
    assert.equal(client.getQueryData(["current-user-profile"]).targets_used, 2);

    // Recordings: patch progress & remove preserves untouched cards
    const r1 = { id: "r-1", state: "active", delete_progress_done: 0, delete_progress_total: 0 };
    const r2 = { id: "r-2", state: "active", delete_progress_done: 0, delete_progress_total: 0 };
    client.setQueryData(["recordings-page", { limit: 24 }], {
      recordings: [r1, r2],
      sessionsById: {},
      targets: [t2],
      pageLength: 2,
      hasMore: false,
      total: 42,
    });
    client.setQueryData(["target-recordings-page", "t-2", { offset: 0 }], {
      rows: [r1, r2],
      hasMore: false,
      total: 12,
    });
    client.setQueryData(["target-recordings-sidebar", "t-2"], [r1, r2]);
    client.setQueryData(["overview-recordings", 50], [r1, r2]);
    client.setQueryData(["recording", "r-1"], r1);

    patchMod.patchRecordingInCache(client, "r-1", {
      state: "deleting",
      delete_progress_done: 5,
      delete_progress_total: 20,
    });
    const pageAfterPatch = client.getQueryData(["recordings-page", { limit: 24 }]);
    assert.equal(pageAfterPatch.recordings[0].state, "deleting");
    assert.equal(pageAfterPatch.recordings[0].delete_progress_done, 5);
    assert.equal(
      pageAfterPatch.recordings[1],
      r2,
      "untouched recording card keeps exact reference",
    );
    assert.equal(
      client.getQueryData(["target-recordings-page", "t-2", { offset: 0 }]).rows[0].state,
      "deleting",
    );
    assert.equal(client.getQueryData(["target-recordings-sidebar", "t-2"])[0].state, "deleting");
    assert.equal(client.getQueryData(["recording", "r-1"]).state, "deleting");

    patchMod.removeRecordingsFromCache(client, ["r-1"]);
    const pageAfterRemove = client.getQueryData(["recordings-page", { limit: 24 }]);
    assert.equal(pageAfterRemove.recordings.length, 1);
    assert.deepEqual(pageAfterRemove.recordings[0], r2);
    assert.equal(pageAfterRemove.pageLength, 1);
    assert.equal(pageAfterRemove.total, 41);
    const targetPageAfterRemove = client.getQueryData([
      "target-recordings-page",
      "t-2",
      { offset: 0 },
    ]);
    assert.equal(targetPageAfterRemove.rows.length, 1);
    assert.equal(targetPageAfterRemove.total, 11);
    assert.deepEqual(client.getQueryData(["target-recordings-sidebar", "t-2"]), [r2]);
    assert.equal(client.getQueryData(["overview-recordings", 50]).length, 1);

    // Nodes, Users, Billing, Proxies, Webhooks referential stability
    const n1 = { id: "n-1", status: "active", max_slots: 4 };
    const n2 = { id: "n-2", status: "active", max_slots: 8 };
    client.setQueryData(["worker-nodes"], [n1, n2]);
    patchMod.patchNodeInCache(client, "n-1", { status: "paused", max_slots: 2 });
    assert.equal(client.getQueryData(["worker-nodes"])[0].status, "paused");
    assert.equal(client.getQueryData(["worker-nodes"])[1], n2);
    patchMod.removeNodeFromCache(client, "n-1");
    assert.deepEqual(client.getQueryData(["worker-nodes"]), [n2]);

    const u1 = { id: "u-1", email: "a@example.com", role: "user" };
    const u2 = { id: "u-2", email: "b@example.com", role: "user" };
    client.setQueryData(["admin-users-list", 1, 20, "", "all", "all"], {
      items: [u1, u2],
      total: 2,
    });
    const u1Updated = { ...u1, role: "admin" };
    patchMod.patchUserInCache(client, u1Updated);
    const usersAfterPatch = client.getQueryData(["admin-users-list", 1, 20, "", "all", "all"]);
    assert.equal(usersAfterPatch.items[0].role, "admin");
    assert.equal(usersAfterPatch.items[1], u2);
    patchMod.removeUserFromCache(client, "u-1");
    const usersAfterRemove = client.getQueryData(["admin-users-list", 1, 20, "", "all", "all"]);
    assert.equal(usersAfterRemove.total, 1);
    assert.deepEqual(usersAfterRemove.items[0], u2);

    const ord1 = { id: "o-1", order_code: "ORD-1", status: "paid" };
    const ord2 = { id: "o-2", order_code: "ORD-2", status: "paid" };
    client.setQueryData(["overview-billing"], {
      recent_orders: [ord1, ord2],
      paid_orders_count: 2,
      refunded_orders_count: 0,
    });
    patchMod.patchBillingOrderRefundedInCache(client, "ORD-1");
    const billingAfter = client.getQueryData(["overview-billing"]);
    assert.equal(billingAfter.recent_orders[0].status, "refunded");
    assert.equal(billingAfter.recent_orders[1], ord2);
    assert.equal(billingAfter.paid_orders_count, 1);
    assert.equal(billingAfter.refunded_orders_count, 1);

    const p1 = { url: "http://1.1.1.1:8080", is_available: true };
    const p2 = { url: "http://2.2.2.2:8080", is_available: false };
    client.setQueryData(["proxy-pool"], {
      total_count: 2,
      available_count: 1,
      strategy: "least_used",
      proxies: [p1, p2],
    });
    patchMod.removeProxyFromCache(client, p1.url);
    const poolAfter = client.getQueryData(["proxy-pool"]);
    assert.equal(poolAfter.total_count, 1);
    assert.equal(poolAfter.available_count, 0);
    assert.deepEqual(poolAfter.proxies[0], p2);

    const w1 = { id: "w-1", url: "https://hook.test/1" };
    const w2 = { id: "w-2", url: "https://hook.test/2" };
    client.setQueryData(["webhooks"], [w1]);
    patchMod.prependWebhookInCache(client, w2);
    assert.deepEqual(client.getQueryData(["webhooks"]), [w2, w1]);
    patchMod.removeWebhookFromCache(client, "w-2");
    assert.deepEqual(client.getQueryData(["webhooks"])[0], w1);

    // -----------------------------------------------------------------------
    // C) Static architectural guards preventing future F5-flash regressions
    // -----------------------------------------------------------------------
    const read = (rel) => fs.readFileSync(path.resolve(root, rel), "utf8");

    // 1) In-page search/tab syncs must specify resetScroll: false
    for (const rel of [
      "src/routes/recordings.index.tsx",
      "src/routes/targets.index.tsx",
      "src/routes/users.tsx",
      "src/routes/users_.$id.tsx",
      "src/routes/discovery.tsx",
      "src/routes/guide.tsx",
      "src/routes/pricing.tsx",
      "src/routes/targets.$id.tsx",
      "src/routes/recordings.$id.tsx",
    ]) {
      const src = read(rel);
      assert.match(
        src,
        /replace:\s*true,\s*resetScroll:\s*false/,
        `${rel} must keep scroll position on in-page search sync`,
      );
    }

    // 2) Revenue page must use keepPreviousData and avoid queryKey refreshNonce wipes
    const revenueSrc = read("src/routes/revenue.tsx");
    assert.match(revenueSrc, /placeholderData:\s*keepPreviousData/);
    assert.doesNotMatch(revenueSrc, /refreshNonce/);

    // 3) Recordings page must subscribe to delete progress per-card, not at page root
    const recIndexSrc = read("src/routes/recordings.index.tsx");
    assert.doesNotMatch(recIndexSrc, /useDeleteProgressMap/);
    assert.match(read("src/components/recordings/recording-card.tsx"), /useDeleteProgress\(/);
    assert.match(read("src/components/recordings/recordings-list-row.tsx"), /useDeleteProgress\(/);

    // 4) Dashboard must split queries into granular slices and isolate useLiveOverrides
    const dashSrc = read("src/routes/dashboard.tsx");
    assert.match(dashSrc, /qk\.overviewLive\(\)/);
    assert.match(dashSrc, /qk\.overviewRecordings\(/);
    assert.match(dashSrc, /qk\.overviewStorage\(/);
    assert.match(dashSrc, /qk\.overviewBilling\(\)/);
    const dashPageStart = dashSrc.indexOf("function DashboardPage()");
    assert.ok(dashPageStart > 0);
    assert.doesNotMatch(
      dashSrc.slice(dashPageStart),
      /useLiveOverrides\(/,
      "DashboardPage root must not subscribe directly to useLiveOverrides()",
    );

    // 5) RecordingThumb must guard against query-string rotation shimmer
    const thumbSrc = read("src/components/recording-thumb.tsx");
    assert.match(thumbSrc, /stableImagePath/);
    assert.match(thumbSrc, /loadedIdentityRef/);
    assert.match(thumbSrc, /memo\(/);

    // 6) Settings S3 BYOS panel must use TanStack Query cache instead of manual loading wipes
    const settingsSrc = read("src/routes/settings.tsx");
    assert.match(settingsSrc, /qk\.s3Storage\(\)/);

    console.log("granular in-place updates & surgical cache patching regressions: OK");
  } finally {
    for (const file of probeFiles) {
      fs.rmSync(file, { force: true });
    }
  }
});
