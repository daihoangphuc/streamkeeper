// Regressions for Cloudflare Worker Edge BFF (AES-GCM cookies, chunking, PKCE, CSRF, proxy auth).
// Run with: npm test (from frontend/)
import assert from "node:assert/strict";
import { test } from "node:test";
import crypto from "node:crypto";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

await test("edge BFF, Turnstile, Web Analytics, Cron uptime and R2 regressions", async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(here, "..");
  const probeDir = path.resolve(root, "node_modules/.cache/sk-test-probes");
  fs.mkdirSync(probeDir, { recursive: true });
  const srcPath = path.resolve(root, "worker-bff.ts");
  const source = fs.readFileSync(srcPath, "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const probeFile = path.resolve(probeDir, "__worker_bff_probe.mjs");
  fs.writeFileSync(probeFile, js);

  const queueSrcPath = path.resolve(root, "worker-billing-queue.ts");
  const queueJs = ts.transpileModule(fs.readFileSync(queueSrcPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const queueProbeFile = path.resolve(probeDir, "__worker_billing_queue_probe.mjs");
  fs.writeFileSync(queueProbeFile, queueJs);

  const uptimeSrcPath = path.resolve(root, "worker-uptime.ts");
  const uptimeJs = ts.transpileModule(fs.readFileSync(uptimeSrcPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const uptimeProbeFile = path.resolve(probeDir, "__worker_uptime_probe.mjs");
  fs.writeFileSync(uptimeProbeFile, uptimeJs);

  const r2SrcPath = path.resolve(root, "worker-r2.ts");
  const r2Js = ts.transpileModule(fs.readFileSync(r2SrcPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const r2ProbeFile = path.resolve(probeDir, "__worker_r2_probe.mjs");
  fs.writeFileSync(r2ProbeFile, r2Js);

  const geoSrcPath = path.resolve(root, "worker-geo.ts");
  const geoJs = ts.transpileModule(fs.readFileSync(geoSrcPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const geoProbeFile = path.resolve(probeDir, "__worker_geo_probe.mjs");
  fs.writeFileSync(geoProbeFile, geoJs);

  const adsSrcPath = path.resolve(root, "worker-ads.ts");
  const adsJs = ts.transpileModule(fs.readFileSync(adsSrcPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const adsProbeFile = path.resolve(probeDir, "__worker_ads_probe.mjs");
  fs.writeFileSync(adsProbeFile, adsJs);

  const vastSrc = fs
    .readFileSync(path.resolve(root, "worker-vast.ts"), "utf8")
    .replace("./worker-ads", "./__worker_ads_probe.mjs");
  const vastJs = ts.transpileModule(vastSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const vastProbeFile = path.resolve(probeDir, "__worker_vast_probe.mjs");
  fs.writeFileSync(vastProbeFile, vastJs);

  const adsRevSrc = fs
    .readFileSync(path.resolve(root, "worker-ads-revenue.ts"), "utf8")
    .replace("./worker-ads", "./__worker_ads_probe.mjs")
    .replace("./worker-bff", "./__worker_bff_probe.mjs");
  const adsRevJs = ts.transpileModule(adsRevSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const adsRevenueProbeFile = path.resolve(probeDir, "__worker_ads_revenue_probe.mjs");
  fs.writeFileSync(adsRevenueProbeFile, adsRevJs);

  const adsClientSrcPath = path.resolve(root, "src/lib/ads-config.ts");
  const adsClientJs = ts.transpileModule(fs.readFileSync(adsClientSrcPath, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const adsClientProbeFile = path.resolve(probeDir, "__ads_config_probe.mjs");
  fs.writeFileSync(adsClientProbeFile, adsClientJs);

  const seoLocalesJs = ts.transpileModule(
    fs.readFileSync(path.resolve(root, "src/lib/seo-locales.ts"), "utf8"),
    {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    },
  ).outputText;
  const seoLocalesProbeFile = path.resolve(probeDir, "__seo_locales_probe.mjs");
  fs.writeFileSync(seoLocalesProbeFile, seoLocalesJs);

  const seoWorkerSrc = fs
    .readFileSync(path.resolve(root, "worker-seo.ts"), "utf8")
    .replace("./src/lib/seo-locales", "./__seo_locales_probe.mjs");
  const seoWorkerJs = ts.transpileModule(seoWorkerSrc, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const seoWorkerProbeFile = path.resolve(probeDir, "__worker_seo_probe.mjs");
  fs.writeFileSync(seoWorkerProbeFile, seoWorkerJs);

  function getSetCookies(res) {
    if (typeof res.headers.getSetCookie === "function") {
      return res.headers.getSetCookie();
    }
    const single = res.headers.get("set-cookie");
    return single ? [single] : [];
  }

  function setCookiesToCookieHeader(setCookies) {
    const jar = new Map();
    for (const line of setCookies) {
      const [pair, ...attrs] = line.split(";");
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      const isDelete = attrs.some((a) => /^max-age=0$/i.test(a.trim())) || val === "";
      if (isDelete) jar.delete(name);
      else jar.set(name, val);
    }
    return Array.from(jar.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  function makeFakeJwt(payloadObj) {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
    return `${header}.${payload}.sig`;
  }

  const origFetch = globalThis.fetch;

  try {
    const bff = await import(pathToFileURL(probeFile).href);
    const SECRET = "super-secret-32-byte-key-for-edge-bff-tests!";
    const ORIGIN = new URL("https://origin.internal.test");
    const BASE_ENV = {
      ASSETS: { fetch: async () => new Response("ok") },
      ORIGIN_URL: ORIGIN.toString(),
      BFF_COOKIE_SECRET: SECRET,
    };

    // 1) Seal & unseal + tamper rejection
    const sealed = await bff.sealJson(
      { mode: "api_key", token: "sk_abc", exp: 9999999999 },
      SECRET,
    );
    assert.ok(sealed.startsWith("v2."), "sealed cookie uses v2 AAD-bound prefix");
    const unsealed = await bff.unsealJson(sealed, SECRET);
    assert.deepEqual(unsealed, { mode: "api_key", token: "sk_abc", exp: 9999999999 });
    const tamperedTail = (sealed.at(-2) === "A" ? "B" : "A") + (sealed.at(-1) === "A" ? "B" : "A");
    assert.equal(await bff.unsealJson(sealed.slice(0, -2) + tamperedTail, SECRET), null);
    assert.equal(await bff.unsealJson(sealed, "wrong-secret-000000000000"), null);

    // 2) Graceful capability probe when BFF secret is unset
    {
      const res = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        { ...BASE_ENV, BFF_COOKIE_SECRET: undefined },
        ORIGIN,
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.deepEqual(data, {
        enabled: false,
        authenticated: false,
        googleEnabled: false,
      });
    }

    // 3) POST /bff/login/key: CSRF protection + upstream verify + HttpOnly cookie (never leaks token)
    {
      const csrfFail = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://evil.example.com",
            "X-Requested-With": "StreamKeeper",
          },
          body: JSON.stringify({ apiKey: "sk_live_1" }),
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(csrfFail.status, 403, "mismatched Origin must be rejected with 403");

      let upstreamAuth = null;
      globalThis.fetch = async (url, init) => {
        assert.equal(String(url), "https://origin.internal.test/api/v1/users/me");
        upstreamAuth = new Headers(init?.headers).get("authorization");
        return new Response(JSON.stringify({ email: "Operator@Example.com", role: "owner" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const okRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
          },
          body: JSON.stringify({ apiKey: "sk_live_1" }),
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(upstreamAuth, "Bearer sk_live_1");
      assert.equal(okRes.status, 200);
      const okJson = await okRes.json();
      assert.equal(okJson.enabled, true);
      assert.equal(okJson.authenticated, true);
      assert.equal(okJson.mode, "api_key");
      assert.equal(okJson.email, "Operator@Example.com");
      assert.equal("token" in okJson, false, "/bff/login/key response must never expose raw token");

      const cookies = getSetCookies(okRes);
      assert.equal(cookies.length, 1);
      assert.match(cookies[0], /^__Host-sk_session=/);
      assert.match(cookies[0], /\bHttpOnly\b/);
      assert.match(cookies[0], /\bSecure\b/);
      assert.match(cookies[0], /\bSameSite=Lax\b/);
      assert.match(cookies[0], /\bPath=\//);
      assert.doesNotMatch(cookies[0], /\bDomain=/i, "__Host- cookies must never set Domain");

      // GET /bff/session reads HttpOnly cookie and strips token
      const cookieHeader = setCookiesToCookieHeader(cookies);
      const sessRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session", {
          headers: { Cookie: cookieHeader },
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(sessRes.status, 200);
      const sessJson = await sessRes.json();
      assert.deepEqual(sessJson, {
        enabled: true,
        authenticated: true,
        googleEnabled: false,
        mode: "api_key",
        email: "Operator@Example.com",
      });
    }

    // 4) Direct Google OAuth 2.0 PKCE login, >4KB chunking, state rejection, CSRF, silent refresh & logout
    {
      const GOOGLE_ENV = {
        ...BASE_ENV,
        GOOGLE_CLIENT_ID: "639804421045-test.apps.googleusercontent.com",
        GOOGLE_CLIENT_SECRET: "GOCSPX-test-secret",
      };

      const removedAuth0Route = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/auth0"),
        GOOGLE_ENV,
        ORIGIN,
      );
      assert.equal(removedAuth0Route.status, 404, "legacy /bff/login/auth0 route must be removed");

      const sessRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        GOOGLE_ENV,
        ORIGIN,
      );
      const sessBody = await sessRes.json();
      assert.equal(sessBody.googleEnabled, true);
      assert.equal("auth0Enabled" in sessBody, false);

      const loginRes = await bff.handleBffRequest(
        new Request(
          "https://streamkeeper.loc.cc/bff/login/google?redirect=%2Frecordings%3Fpage%3D2",
        ),
        GOOGLE_ENV,
        ORIGIN,
      );
      assert.equal(loginRes.status, 302);
      const authUrl = new URL(loginRes.headers.get("location"));
      assert.equal(authUrl.origin, "https://accounts.google.com");
      assert.equal(authUrl.pathname, "/o/oauth2/v2/auth");
      assert.equal(authUrl.searchParams.get("client_id"), GOOGLE_ENV.GOOGLE_CLIENT_ID);
      assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
      assert.equal(authUrl.searchParams.get("access_type"), "offline");
      assert.equal(authUrl.searchParams.get("prompt"), "select_account consent");
      assert.equal(
        authUrl.searchParams.get("redirect_uri"),
        "https://streamkeeper.loc.cc/bff/callback",
      );
      const state = authUrl.searchParams.get("state");
      const nonce = authUrl.searchParams.get("nonce");
      assert.ok(state && state.length > 10);
      assert.ok(nonce && nonce.length > 10, "Google OAuth login URL must include OIDC nonce");
      const pkceCookie = setCookiesToCookieHeader(getSetCookies(loginRes));
      assert.match(pkceCookie, /^__Host-sk_pkce=/);

      // Mismatched state rejects safely without calling Google token endpoint
      const badStateRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/callback?code=abc&state=wrong", {
          headers: { Cookie: pkceCookie },
        }),
        GOOGLE_ENV,
        ORIGIN,
      );
      assert.equal(badStateRes.status, 302);
      assert.equal(
        badStateRes.headers.get("location"),
        "https://streamkeeper.loc.cc/login?error=invalid_state",
      );

      // Mismatched OIDC nonce / aud / unverified email rejects safely
      for (const badClaims of [
        {
          iss: "https://accounts.google.com",
          aud: GOOGLE_ENV.GOOGLE_CLIENT_ID,
          sub: "100200300",
          email: "creator@gmail.com",
          email_verified: true,
          nonce: "wrong-nonce",
        },
        {
          iss: "https://accounts.google.com",
          aud: "other-client.apps.googleusercontent.com",
          sub: "100200300",
          email: "creator@gmail.com",
          email_verified: true,
          nonce,
        },
        {
          iss: "https://accounts.google.com",
          aud: GOOGLE_ENV.GOOGLE_CLIENT_ID,
          sub: "100200300",
          email: "creator@gmail.com",
          email_verified: false,
          nonce,
        },
      ]) {
        globalThis.fetch = async () =>
          new Response(
            JSON.stringify({
              id_token: makeFakeJwt(badClaims),
              expires_in: 3600,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        const badClaimRes = await bff.handleBffRequest(
          new Request(
            `https://streamkeeper.loc.cc/bff/callback?code=g_code_bad&state=${encodeURIComponent(state)}`,
            { headers: { Cookie: pkceCookie } },
          ),
          GOOGLE_ENV,
          ORIGIN,
        );
        assert.equal(badClaimRes.status, 302);
        assert.equal(
          badClaimRes.headers.get("location"),
          "https://streamkeeper.loc.cc/login?error=invalid_id_token",
        );
      }

      // Huge Google ID token (> 4KB) chunks seamlessly across __Host-sk_session, .1, ...
      const hugeGoogleIdToken = makeFakeJwt({
        iss: "https://accounts.google.com",
        aud: GOOGLE_ENV.GOOGLE_CLIENT_ID,
        sub: "100200300",
        email: "creator@gmail.com",
        email_verified: true,
        nonce,
        pad: "g".repeat(2600),
      });
      let exchangedForm = null;
      globalThis.fetch = async (url, init) => {
        assert.equal(String(url), "https://oauth2.googleapis.com/token");
        exchangedForm = new URLSearchParams(String(init?.body));
        return new Response(
          JSON.stringify({
            access_token: "ya29.opaque",
            id_token: hugeGoogleIdToken,
            refresh_token: "1//google_rt_abc",
            expires_in: 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };

      const cbRes = await bff.handleBffRequest(
        new Request(
          `https://streamkeeper.loc.cc/bff/callback?code=g_code_1&state=${encodeURIComponent(state)}`,
          { headers: { Cookie: pkceCookie } },
        ),
        GOOGLE_ENV,
        ORIGIN,
      );
      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.get("location"), "https://streamkeeper.loc.cc/recordings?page=2");
      assert.equal(exchangedForm.get("grant_type"), "authorization_code");
      assert.equal(exchangedForm.get("client_secret"), GOOGLE_ENV.GOOGLE_CLIENT_SECRET);
      assert.ok((exchangedForm.get("code_verifier") ?? "").length >= 32);

      const cbCookies = getSetCookies(cbRes);
      assert.ok(
        cbCookies.some((c) => c.startsWith("__Host-sk_pkce=;")),
        "PKCE cookie is cleared on callback",
      );
      const sessionChunks = cbCookies.filter((c) => /^__Host-sk_session(\.\d+)?=[^;]/.test(c));
      assert.ok(
        sessionChunks.length >= 2,
        `expected multi-chunk cookie, got ${sessionChunks.length}`,
      );
      for (const sc of sessionChunks) {
        assert.ok(
          sc.length < 3800,
          `each cookie header must fit safely under 4096B (got ${sc.length})`,
        );
      }

      // Reassemble chunked cookie inside prepareBffApiProxy & test proxy behaviors
      const chunkedJar = setCookiesToCookieHeader(cbCookies) + "; ui_pref=compact";
      const apiUrl = new URL("https://streamkeeper.loc.cc/api/v1/users/me");
      const proxied = await bff.prepareBffApiProxy(
        new Request(apiUrl, { headers: { Cookie: chunkedJar } }),
        apiUrl,
        GOOGLE_ENV,
      );
      assert.equal(proxied.errorResponse, undefined);
      assert.equal(proxied.headers.get("authorization"), `Bearer ${hugeGoogleIdToken}`);
      assert.equal(proxied.headers.get("x-auth0-id-token"), null);
      assert.equal(
        proxied.headers.get("cookie"),
        "ui_pref=compact",
        "BFF session cookies must be stripped before forwarding to VPS origin",
      );

      // Mutating request via cookie MUST enforce CSRF
      const mutUrl = new URL("https://streamkeeper.loc.cc/api/v1/targets");
      const csrfBlocked = await bff.prepareBffApiProxy(
        new Request(mutUrl, {
          method: "POST",
          headers: {
            Cookie: chunkedJar,
            Origin: "https://streamkeeper.loc.cc",
          },
        }),
        mutUrl,
        GOOGLE_ENV,
      );
      assert.equal(csrfBlocked.errorResponse?.status, 403);

      // Edge Node request carrying explicit Authorization: Bearer bypasses cookie/CSRF
      const nodeUrl = new URL("https://streamkeeper.loc.cc/api/v1/nodes/heartbeat");
      const nodeProxy = await bff.prepareBffApiProxy(
        new Request(nodeUrl, {
          method: "POST",
          headers: { Authorization: "Bearer sk_node_token" },
        }),
        nodeUrl,
        GOOGLE_ENV,
      );
      assert.equal(nodeProxy.errorResponse, undefined);
      assert.equal(nodeProxy.headers.get("authorization"), "Bearer sk_node_token");

      // Silent refresh when Google id_token is expiring within 120s
      const expiringSealed = await bff.sealJson(
        {
          mode: "google",
          token: hugeGoogleIdToken,
          idToken: hugeGoogleIdToken,
          refreshToken: "1//google_rt_abc",
          email: "creator@gmail.com",
          exp: Math.floor(Date.now() / 1000) + 30,
        },
        SECRET,
      );
      const freshGoogleId = makeFakeJwt({
        iss: "https://accounts.google.com",
        sub: "100200300",
        email: "creator@gmail.com",
        n: 2,
      });
      let googleRefreshed = false;
      globalThis.fetch = async (url, init) => {
        googleRefreshed = true;
        assert.equal(String(url), "https://oauth2.googleapis.com/token");
        const form = new URLSearchParams(String(init?.body));
        assert.equal(form.get("grant_type"), "refresh_token");
        assert.equal(form.get("refresh_token"), "1//google_rt_abc");
        return new Response(JSON.stringify({ id_token: freshGoogleId, expires_in: 3600 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const refreshedProxy = await bff.prepareBffApiProxy(
        new Request(apiUrl, { headers: { Cookie: `__Host-sk_session=${expiringSealed}` } }),
        apiUrl,
        GOOGLE_ENV,
      );
      assert.equal(googleRefreshed, true);
      assert.equal(refreshedProxy.headers.get("authorization"), `Bearer ${freshGoogleId}`);
      assert.ok(refreshedProxy.setCookies.length >= 1);

      // Logout revokes refresh_token & clears ALL session chunks
      let revoked = null;
      globalThis.fetch = async (url, init) => {
        assert.equal(String(url), "https://oauth2.googleapis.com/revoke");
        revoked = new URLSearchParams(String(init?.body)).get("token");
        return new Response("", { status: 200 });
      };
      const logoutRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/logout", {
          method: "POST",
          headers: {
            Cookie: chunkedJar,
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
          },
        }),
        GOOGLE_ENV,
        ORIGIN,
      );
      assert.equal(logoutRes.status, 200);
      assert.equal(revoked, "1//google_rt_abc");
      const logoutJson = await logoutRes.json();
      assert.deepEqual(logoutJson, { ok: true });
      const cleared = getSetCookies(logoutRes);
      assert.ok(cleared.some((c) => c.startsWith("__Host-sk_session=;")));
      assert.ok(cleared.some((c) => c.startsWith("__Host-sk_session.1=;")));
    }

    // 5) Stateless billing webhooks bypass BFF session injection and CSRF
    {
      const sessionToken = await bff.sealJson(
        { mode: "api_key", token: "sk_user_session_123", exp: 9999999999 },
        SECRET,
      );
      const webhookUrl = new URL("https://streamkeeper.loc.cc/api/v1/billing/webhook/payos");
      const res = await bff.prepareBffApiProxy(
        new Request(webhookUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Cookie: `__Host-sk_session=${sessionToken}`,
          },
          body: JSON.stringify({ orderCode: 123 }),
        }),
        webhookUrl,
        BASE_ENV,
      );
      assert.equal(res.errorResponse, undefined);
      assert.equal(res.headers.get("authorization"), null);
      assert.equal(res.setCookies.length, 0);
    }

    // 9) Cloudflare Queues Edge Producer & Consumer for Polar.sh Standard Webhooks
    {
      const bq = await import(pathToFileURL(queueProbeFile).href);
      const nowSec = Math.floor(Date.now() / 1000);

      function signPolar(
        rawBody,
        secret,
        { id = "msg_edge_1", ts = nowSec, decodeWhsec = false } = {},
      ) {
        const key = decodeWhsec
          ? Buffer.from(secret.slice("whsec_".length), "base64")
          : Buffer.from(secret, "utf8");
        const sig = crypto
          .createHmac("sha256", key)
          .update(`${id}.${ts}.${rawBody}`, "utf8")
          .digest("base64");
        return {
          "Content-Type": "application/json",
          "webhook-id": id,
          "webhook-timestamp": String(ts),
          "webhook-signature": `v1,${sig}`,
        };
      }

      const polarSecret = "polar_whs_edge_test_secret_999";
      const sampleBody = JSON.stringify({
        type: "order.paid",
        data: { id: "ord_polar_edge_1", subtotal_amount: 599, currency: "usd" },
      });

      // Edge signature verifier accepts both literal polar_whs_ and base64 whsec_ secrets
      const validHeaders = new Headers(signPolar(sampleBody, polarSecret));
      const okLiteral = await bq.verifyPolarWebhookSignatureEdge(
        sampleBody,
        validHeaders,
        polarSecret,
        nowSec,
      );
      assert.equal(okLiteral.ok, true);

      const whsecSecret =
        "whsec_" + Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
      const whsecHeaders = new Headers(signPolar(sampleBody, whsecSecret, { decodeWhsec: true }));
      const okWhsec = await bq.verifyPolarWebhookSignatureEdge(
        sampleBody,
        whsecHeaders,
        whsecSecret,
        nowSec,
      );
      assert.equal(okWhsec.ok, true);

      // Reject stale timestamp (> 300s) and tampered body before enqueueing
      const staleHeaders = new Headers(signPolar(sampleBody, polarSecret, { ts: nowSec - 600 }));
      const staleRes = await bq.verifyPolarWebhookSignatureEdge(
        sampleBody,
        staleHeaders,
        polarSecret,
        nowSec,
      );
      assert.equal(staleRes.ok, false);

      const queuedMessages = [];
      const queueEnv = {
        POLAR_WEBHOOK_SECRET: polarSecret,
        BILLING_QUEUE_RELAY_SECRET: "relay-secret-abc",
        BILLING_WEBHOOK_QUEUE: {
          async send(msg) {
            queuedMessages.push(msg);
          },
        },
      };

      const webhookUrl = new URL("https://streamkeeper.loc.cc/api/v1/billing/webhook/polar");
      // Unauthenticated spam must be rejected with 401 and burn ZERO queue operations
      const badReq = new Request(webhookUrl, {
        method: "POST",
        headers: signPolar(sampleBody, "wrong-secret"),
        body: sampleBody,
      });
      const badRes = await bq.handleEdgeBillingWebhook(badReq, webhookUrl, queueEnv);
      assert.equal(badRes.status, 401);
      assert.equal(queuedMessages.length, 0);

      // Unsupported provider & unconfigured secret MUST fail-closed (zero queue ops)
      const unknownUrl = new URL("https://streamkeeper.loc.cc/api/v1/billing/webhook/unknown");
      const unknownRes = await bq.handleEdgeBillingWebhook(
        new Request(unknownUrl, { method: "POST", body: sampleBody }),
        unknownUrl,
        queueEnv,
      );
      assert.equal(unknownRes.status, 404);
      assert.equal(queuedMessages.length, 0);

      const noSecretRes = await bq.handleEdgeBillingWebhook(
        new Request(webhookUrl, { method: "POST", body: sampleBody }),
        webhookUrl,
        { BILLING_WEBHOOK_QUEUE: queueEnv.BILLING_WEBHOOK_QUEUE },
      );
      assert.equal(noSecretRes.status, 503);
      assert.equal(queuedMessages.length, 0);

      // Valid signed webhook enqueues immediately and replies 200 without contacting origin
      const goodReq = new Request(webhookUrl, {
        method: "POST",
        headers: signPolar(sampleBody, polarSecret),
        body: sampleBody,
      });
      const goodRes = await bq.handleEdgeBillingWebhook(goodReq, webhookUrl, queueEnv);
      assert.equal(goodRes.status, 200);
      const goodJson = await goodRes.json();
      assert.equal(goodJson.ok, true);
      assert.equal(goodJson.status, "queued");
      assert.equal(queuedMessages.length, 1);
      assert.equal(queuedMessages[0].provider, "polar");
      assert.equal(queuedMessages[0].rawBody, sampleBody);

      // Consumer relays to origin with X-SK-Queue-Relay headers; acks 200, retries 502 with backoff
      const acked = [];
      const retried = [];
      let relayedHeaders = null;
      let callCount = 0;
      globalThis.fetch = async (targetUrl, init) => {
        callCount += 1;
        assert.equal(
          String(targetUrl),
          "https://origin.internal.test/api/v1/billing/webhook/polar",
        );
        relayedHeaders = new Headers(init?.headers);
        if (callCount === 1) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return new Response(JSON.stringify({ ok: true, status: "paid" }), { status: 200 });
      };

      const makeBatch = (attempts) => ({
        queue: "streamkeeper-billing-webhooks",
        messages: [
          {
            id: "qmsg-1",
            timestamp: new Date(),
            attempts,
            body: queuedMessages[0],
            ack: () => acked.push(attempts),
            retry: (opts) => retried.push({ attempts, delaySeconds: opts?.delaySeconds }),
          },
        ],
      });

      // Attempt 1 -> VPS returns 502 (restarting) -> retries with 15s backoff
      await bq.consumeBillingWebhookBatch(makeBatch(1), queueEnv, ORIGIN);
      assert.equal(acked.length, 0);
      assert.deepEqual(retried, [{ attempts: 1, delaySeconds: 15 }]);
      assert.equal(relayedHeaders.get("x-sk-queue-relay"), "1");
      assert.equal(relayedHeaders.get("x-sk-queue-relay-secret"), "relay-secret-abc");

      // Attempt 2 -> VPS is back (200 OK) -> acked!
      await bq.consumeBillingWebhookBatch(makeBatch(2), queueEnv, ORIGIN);
      assert.deepEqual(acked, [2]);
      assert.equal(bq.computeRetryDelaySeconds(1), 15);
      assert.equal(bq.computeRetryDelaySeconds(3), 60);
      assert.equal(bq.computeRetryDelaySeconds(8), 300);

      // 10) Edge Rate Limiting on BFF login & invalid webhook signature flood
      bff.resetBffRateLimits();
      bq.resetBillingQueueRateLimits();

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ detail: "Unauthorized" }), { status: 401 });
      for (let i = 0; i < 15; i += 1) {
        const loginReq = new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
            "CF-Connecting-IP": "198.51.100.77",
          },
          body: JSON.stringify({ apiKey: `sk_bad_${i}` }),
        });
        const r = await bff.handleBffRequest(loginReq, BASE_ENV, ORIGIN);
        assert.equal(r.status, 401);
      }
      const throttledLogin = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
            "CF-Connecting-IP": "198.51.100.77",
          },
          body: JSON.stringify({ apiKey: "sk_bad_overflow" }),
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(throttledLogin.status, 429);
      assert.ok(Number(throttledLogin.headers.get("retry-after")) >= 1);
      bff.resetBffRateLimits();

      for (let i = 0; i < 60; i += 1) {
        const spamReq = new Request(webhookUrl, {
          method: "POST",
          headers: {
            ...signPolar(sampleBody, "wrong-secret"),
            "CF-Connecting-IP": "198.51.100.88",
          },
          body: sampleBody,
        });
        const r = await bq.handleEdgeBillingWebhook(spamReq, webhookUrl, queueEnv);
        assert.equal(r.status, 401);
      }
      const throttledWh = await bq.handleEdgeBillingWebhook(
        new Request(webhookUrl, {
          method: "POST",
          headers: {
            ...signPolar(sampleBody, "wrong-secret"),
            "CF-Connecting-IP": "198.51.100.88",
          },
          body: sampleBody,
        }),
        webhookUrl,
        queueEnv,
      );
      assert.equal(throttledWh.status, 429);
      bq.resetBillingQueueRateLimits();
    }

    // 11) Security hardening regressions (AAD domain separation, relay-header strip, Google revoke, security headers)
    {
      // AAD prevents PKCE <-> Session cookie swap even with the exact same secret
      const pkceCipher = await bff.sealJson(
        { provider: "google", state: "s1", codeVerifier: "v1", redirect: "/", exp: 9999999999 },
        SECRET,
        "bff-pkce",
      );
      assert.ok(pkceCipher.startsWith("v2."));
      assert.equal(
        await bff.unsealJson(pkceCipher, SECRET, "bff-session"),
        null,
        "PKCE cookie must not decrypt as a session cookie",
      );
      assert.equal(
        await bff.unsealJson("v1." + pkceCipher.slice(3), SECRET, "bff-session"),
        null,
        "Prefix-downgrade from v2 to v1 must fail GCM tag verification",
      );
      assert.ok(await bff.unsealJson(pkceCipher, SECRET, "bff-pkce"));

      // Legacy v1 session cookie (no AAD) still decrypts for zero-downtime rollout,
      // while v1 is strictly rejected for PKCE cookies.
      const legacyKey = await crypto.webcrypto.subtle.importKey(
        "raw",
        await crypto.webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(SECRET)),
        { name: "AES-GCM" },
        false,
        ["encrypt"],
      );
      const legacyIv = crypto.randomBytes(12);
      const legacyCipher = await crypto.webcrypto.subtle.encrypt(
        { name: "AES-GCM", iv: legacyIv },
        legacyKey,
        new TextEncoder().encode(
          JSON.stringify({ mode: "api_key", token: "sk_legacy", exp: 9999999999 }),
        ),
      );
      const legacyV1 = `v1.${Buffer.from(legacyIv).toString("base64url")}.${Buffer.from(legacyCipher).toString("base64url")}`;
      assert.deepEqual(await bff.unsealJson(legacyV1, SECRET, "bff-session"), {
        mode: "api_key",
        token: "sk_legacy",
        exp: 9999999999,
      });
      assert.equal(
        await bff.unsealJson(legacyV1, SECRET, "bff-pkce"),
        null,
        "Legacy v1 cookies must never be accepted for PKCE flows",
      );

      // External client cannot spoof X-SK-Queue-Relay headers through prepareBffApiProxy
      const relaySpoofUrl = new URL("https://streamkeeper.loc.cc/api/v1/billing/webhook/polar");
      const spoofedProxy = await bff.prepareBffApiProxy(
        new Request(relaySpoofUrl, {
          method: "POST",
          headers: {
            "x-sk-queue-relay": "1",
            "x-sk-queue-relay-secret": "stolen-or-guessed",
            "x-sk-queue-trace-id": "trace-spoof",
          },
        }),
        relaySpoofUrl,
        BASE_ENV,
      );
      assert.equal(spoofedProxy.headers.get("x-sk-queue-relay"), null);
      assert.equal(spoofedProxy.headers.get("x-sk-queue-relay-secret"), null);
      assert.equal(spoofedProxy.headers.get("x-sk-queue-trace-id"), null);

      // BFF responses carry nosniff, DENY framing, Referrer-Policy, Permissions-Policy, and HSTS
      const secRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(secRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(secRes.headers.get("x-frame-options"), "DENY");
      assert.equal(secRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
      assert.equal(secRes.headers.get("cross-origin-resource-policy"), "same-origin");
      assert.match(secRes.headers.get("permissions-policy") ?? "", /camera=\(\)/);
      assert.match(secRes.headers.get("strict-transport-security") ?? "", /includeSubDomains/);

      // /bff/login/key never forwards client-spoofed X-Forwarded-For to origin
      let capturedXff = null;
      let capturedCfIp = null;
      globalThis.fetch = async (_url, init) => {
        const hdrs = new Headers(init?.headers);
        capturedXff = hdrs.get("x-forwarded-for");
        capturedCfIp = hdrs.get("cf-connecting-ip");
        return new Response(JSON.stringify({ email: "safe@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const spoofRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
            "CF-Connecting-IP": "198.51.100.42",
            "X-Forwarded-For": "127.0.0.1, 10.0.0.1",
          },
          body: JSON.stringify({ apiKey: "sk_live_2" }),
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(spoofRes.status, 200);
      assert.equal(capturedCfIp, "198.51.100.42");
      assert.equal(capturedXff, "198.51.100.42");

      // Google logout performs best-effort refresh_token revocation
      const googleSession = await bff.sealJson(
        {
          mode: "google",
          token: makeFakeJwt({ sub: "123", email: "g@example.com" }),
          refreshToken: "1//revoke_me_rt",
          email: "g@example.com",
          exp: Math.floor(Date.now() / 1000) + 3600,
        },
        SECRET,
      );
      let revokedToken = null;
      globalThis.fetch = async (url, init) => {
        assert.equal(String(url), "https://oauth2.googleapis.com/revoke");
        revokedToken = new URLSearchParams(String(init?.body)).get("token");
        return new Response("", { status: 200 });
      };
      const gLogout = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/logout", {
          method: "POST",
          headers: {
            Cookie: `__Host-sk_session=${googleSession}`,
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
          },
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(gLogout.status, 200);
      assert.equal(revokedToken, "1//revoke_me_rt");
      assert.match(gLogout.headers.get("clear-site-data") ?? "", /"cookies"/);
    }

    // 12) Cloudflare Free-Tier Upgrades: Turnstile, Web Analytics, Cron Uptime, and R2 Edge Serve
    {
      const TURNSTILE_ENV = {
        ...BASE_ENV,
        TURNSTILE_SITE_KEY: "0x4AAAAAAA_test_site_key",
        TURNSTILE_SECRET_KEY: "0x4AAAAAAA_test_secret_key",
        CF_WEB_ANALYTICS_TOKEN: "0123456789abcdef0123456789abcdef",
      };

      // GET /bff/session surfaces turnstileSiteKey and valid 32-hex webAnalyticsToken
      const capRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        TURNSTILE_ENV,
        ORIGIN,
      );
      const capJson = await capRes.json();
      assert.equal(capJson.turnstileSiteKey, "0x4AAAAAAA_test_site_key");
      assert.equal(capJson.webAnalyticsToken, "0123456789abcdef0123456789abcdef");

      // Malformed webAnalyticsToken is omitted
      const badTokenRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        { ...BASE_ENV, CF_WEB_ANALYTICS_TOKEN: "not-a-valid-hex-token!" },
        ORIGIN,
      );
      assert.equal("webAnalyticsToken" in (await badTokenRes.json()), false);

      // POST /bff/login/key rejects missing turnstileToken (400) before contacting VPS
      let originCalled = false;
      globalThis.fetch = async () => {
        originCalled = true;
        return new Response("{}", { status: 200 });
      };
      const noTsRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
          },
          body: JSON.stringify({ apiKey: "sk_live_1" }),
        }),
        TURNSTILE_ENV,
        ORIGIN,
      );
      assert.equal(noTsRes.status, 400);
      assert.equal(originCalled, false);

      // Wrong hostname from Turnstile siteverify is rejected (403) before contacting VPS
      globalThis.fetch = async (url) => {
        if (String(url).includes("challenges.cloudflare.com")) {
          return new Response(JSON.stringify({ success: true, hostname: "evil.example.com" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        originCalled = true;
        return new Response("{}", { status: 200 });
      };
      const badHostTsRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
          },
          body: JSON.stringify({ apiKey: "sk_live_1", turnstileToken: "ts_tok_wrong_host" }),
        }),
        TURNSTILE_ENV,
        ORIGIN,
      );
      assert.equal(badHostTsRes.status, 403);
      assert.equal(originCalled, false);

      // Valid Turnstile verification passes through to VPS /api/v1/users/me
      globalThis.fetch = async (url) => {
        if (String(url).includes("challenges.cloudflare.com")) {
          return new Response(JSON.stringify({ success: true, hostname: "streamkeeper.loc.cc" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ email: "ops@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const okTsRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
          },
          body: JSON.stringify({ apiKey: "sk_live_1", turnstileToken: "ts_tok_ok" }),
        }),
        TURNSTILE_ENV,
        ORIGIN,
      );
      assert.equal(okTsRes.status, 200);
      bff.resetBffRateLimits();

      // Cloudflare Cron Uptime Monitor: healthy -> down alert -> cooldown dedup -> recovery alert
      const uptime = await import(pathToFileURL(uptimeProbeFile).href);
      uptime.resetUptimeMonitorState();
      const sentMessages = [];
      let simulateDown = false;
      globalThis.fetch = async (url, init) => {
        const target = String(url);
        if (target.includes("api.telegram.org")) {
          sentMessages.push(JSON.parse(String(init?.body)));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (simulateDown && target.endsWith("/readyz")) {
          return new Response(JSON.stringify({ status: "not_ready" }), { status: 503 });
        }
        return new Response(
          JSON.stringify({ status: target.endsWith("/readyz") ? "ready" : "ok" }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      };
      const uptimeEnv = {
        ORIGIN_URL: ORIGIN.toString(),
        UPTIME_TELEGRAM_BOT_TOKEN: "123:test_bot_token",
        UPTIME_TELEGRAM_CHAT_ID: "-100999",
        UPTIME_ALERT_COOLDOWN_SECONDS: "900",
      };
      const t0 = 1_700_000_000_000;
      const rUp = await uptime.runEdgeUptimeCheck(uptimeEnv, ORIGIN, t0);
      assert.equal(rUp.healthy, true);
      assert.equal(rUp.alertSent, false);

      simulateDown = true;
      const rDown1 = await uptime.runEdgeUptimeCheck(uptimeEnv, ORIGIN, t0 + 300_000);
      assert.equal(rDown1.healthy, false);
      assert.equal(rDown1.alertSent, true);
      assert.equal(rDown1.alertKind, "down");

      // Within 900s cooldown -> deduplicated
      const rDown2 = await uptime.runEdgeUptimeCheck(uptimeEnv, ORIGIN, t0 + 600_000);
      assert.equal(rDown2.healthy, false);
      assert.equal(rDown2.alertSent, false);

      // Recovered -> sends recovery notice
      simulateDown = false;
      const rRec = await uptime.runEdgeUptimeCheck(uptimeEnv, ORIGIN, t0 + 900_000);
      assert.equal(rRec.healthy, true);
      assert.equal(rRec.alertSent, true);
      assert.equal(rRec.alertKind, "recovered");
      assert.equal(sentMessages.length, 2);

      // Cloudflare R2 Edge Direct Serve: HMAC-SHA256 verification + direct R2 hit + 403 bad sig
      const r2 = await import(pathToFileURL(r2ProbeFile).href);
      const mediaSecret = "edge-r2-signing-secret-32-bytes!";
      const futureExp = Math.floor(Date.now() / 1000) + 3600;
      const key = "sess-abc/thumb.webp";
      const goodSig = crypto
        .createHmac("sha256", mediaSecret)
        .update(`${key}:${futureExp}:0`)
        .digest("hex");
      const r2Env = {
        MEDIA_SIGNING_SECRET: mediaSecret,
        R2_ASSETS: {
          async get(k) {
            if (k !== key) return null;
            return {
              body: new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array([82, 73, 70, 70]));
                  controller.close();
                },
              }),
              httpEtag: '"etag-thumb-1"',
              size: 4,
              httpMetadata: { contentType: "image/webp" },
            };
          },
        },
      };
      const goodMediaUrl = new URL(
        `https://streamkeeper.loc.cc/media/${key}?exp=${futureExp}&sig=${goodSig}`,
      );
      const r2Hit = await r2.tryServeSignedR2Asset(new Request(goodMediaUrl), goodMediaUrl, r2Env);
      assert.equal(r2Hit?.status, 200);
      assert.equal(r2Hit?.headers.get("x-streamkeeper-media-source"), "r2-edge");
      assert.equal(r2Hit?.headers.get("content-type"), "image/webp");

      // Tampered signature must return 403 immediately at Edge
      const badMediaUrl = new URL(
        `https://streamkeeper.loc.cc/media/${key}?exp=${futureExp}&sig=${"0".repeat(64)}`,
      );
      const r2Denied = await r2.tryServeSignedR2Asset(new Request(badMediaUrl), badMediaUrl, r2Env);
      assert.equal(r2Denied?.status, 403);

      // Non-thumbnail .ts segment skips R2 and returns null (falls back to origin)
      const segUrl = new URL(
        `https://streamkeeper.loc.cc/media/sess-abc/seg_00001.ts?exp=${futureExp}&sig=${goodSig}`,
      );
      assert.equal(await r2.tryServeSignedR2Asset(new Request(segUrl), segUrl, r2Env), null);
    }

    // 11) Cancel-aware Cloudflare Edge Cache tee:
    //     (a) completed segment stores with public Cache-Control & returns private to browser
    //     (b) aborted browser read immediately cancels upstream origin & does NOT commit partial cache
    {
      const workerSrc = fs
        .readFileSync(path.resolve(root, "worker.ts"), "utf8")
        .replace("./worker-ads-revenue", "./__worker_ads_revenue_probe.mjs")
        .replace("./worker-ads", "./__worker_ads_probe.mjs")
        .replace("./worker-vast", "./__worker_vast_probe.mjs")
        .replace("./worker-bff", "./__worker_bff_probe.mjs")
        .replace("./worker-billing-queue", "./__worker_billing_queue_probe.mjs")
        .replace("./worker-geo", "./__worker_geo_probe.mjs")
        .replace("./worker-r2", "./__worker_r2_probe.mjs")
        .replace("./worker-seo", "./__worker_seo_probe.mjs")
        .replace("./worker-uptime", "./__worker_uptime_probe.mjs");
      const workerJs = ts.transpileModule(workerSrc, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const workerProbeFile = path.resolve(probeDir, "__worker_main_probe.mjs");
      fs.writeFileSync(workerProbeFile, workerJs);
      try {
        const workerMod = await import(pathToFileURL(workerProbeFile).href);
        const stored = new Map();
        const waitPromises = [];
        const fakeCtx = { waitUntil: (p) => waitPromises.push(p) };
        const fakeCache = {
          async match(req) {
            const hit = stored.get(req.url);
            return hit ? hit.clone() : undefined;
          },
          async put(req, res) {
            const cc = res.headers.get("cache-control") || "";
            if (/\bprivate\b/i.test(cc)) {
              // Mirrors Cloudflare Cache API: refuses `private` responses.
              await res.arrayBuffer().catch(() => {});
              return;
            }
            const buf = await res.arrayBuffer();
            stored.set(req.url, new Response(buf, { status: res.status, headers: res.headers }));
          },
        };

        // (a) Complete download commits to edge cache with public Cache-Control
        const keyReq = new Request(
          "https://streamkeeper.loc.cc/media/s/seg_00001.ts?exp=9999999999&sig=abc&p=1",
        );
        const upstreamComplete = new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([1, 2, 3, 4]));
              c.enqueue(new Uint8Array([5, 6, 7, 8]));
              c.close();
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "video/mp2t",
              "Cache-Control": "private, max-age=604800, immutable",
            },
          },
        );
        const clientRes = workerMod.streamWithCancelAwareEdgeCache(
          upstreamComplete,
          keyReq,
          3600,
          fakeCache,
          fakeCtx,
        );
        assert.equal(clientRes.headers.get("x-streamkeeper-edge-cache"), "MISS");
        assert.match(
          clientRes.headers.get("cache-control") || "",
          /^private, max-age=3600, immutable$/,
        );
        const clientBytes = new Uint8Array(await clientRes.arrayBuffer());
        assert.deepEqual([...clientBytes], [1, 2, 3, 4, 5, 6, 7, 8]);
        await Promise.allSettled(waitPromises);
        const cachedEntry = await fakeCache.match(keyReq);
        assert.ok(cachedEntry, "completed .ts segment must be stored in Cloudflare Edge Cache");
        assert.match(
          cachedEntry.headers.get("cache-control") || "",
          /^public, max-age=3600, immutable$/,
        );
        assert.deepEqual(
          [...new Uint8Array(await cachedEntry.arrayBuffer())],
          [1, 2, 3, 4, 5, 6, 7, 8],
        );

        // (b) Aborted seek cancels upstream immediately & does NOT commit partial entry
        let upstreamCancelled = false;
        let pulls = 0;
        const abortKeyReq = new Request(
          "https://streamkeeper.loc.cc/media/s/seg_00099.ts?exp=9999999999&sig=abc&p=1",
        );
        const upstreamSlow = new Response(
          new ReadableStream({
            pull(c) {
              pulls += 1;
              if (pulls === 1) {
                c.enqueue(new Uint8Array([9, 9, 9]));
              }
            },
            cancel() {
              upstreamCancelled = true;
            },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "video/mp2t",
              "Cache-Control": "private, max-age=604800, immutable",
            },
          },
        );
        const abortedRes = workerMod.streamWithCancelAwareEdgeCache(
          upstreamSlow,
          abortKeyReq,
          3600,
          fakeCache,
          fakeCtx,
        );
        const reader = abortedRes.body.getReader();
        const firstChunk = await reader.read();
        assert.deepEqual([...firstChunk.value], [9, 9, 9]);
        await reader.cancel("user scrubbed away");
        await Promise.allSettled(waitPromises);
        assert.equal(
          upstreamCancelled,
          true,
          "aborting browser stream must cancel upstream origin fetch",
        );
        assert.equal(
          await fakeCache.match(abortKeyReq),
          undefined,
          "aborted partial segment must never be committed to Edge Cache",
        );

        // (c) Oversized (>16MB) response bypasses Edge Cache copy to protect Worker RAM
        const hugeKeyReq = new Request(
          "https://streamkeeper.loc.cc/media/s/seg_00100.ts?exp=9999999999&sig=abc&p=1",
        );
        const upstreamHuge = new Response(new Uint8Array([7, 7, 7, 7]), {
          status: 200,
          headers: {
            "Content-Type": "video/mp2t",
            "Content-Length": String(20 * 1024 * 1024),
            "Cache-Control": "private, max-age=604800, immutable",
          },
        });
        const hugeRes = workerMod.streamWithCancelAwareEdgeCache(
          upstreamHuge,
          hugeKeyReq,
          3600,
          fakeCache,
          fakeCtx,
        );
        assert.deepEqual([...new Uint8Array(await hugeRes.arrayBuffer())], [7, 7, 7, 7]);
        assert.equal(
          await fakeCache.match(hugeKeyReq),
          undefined,
          "oversized >16MB media must bypass Worker cache copy",
        );

        // (c2) Cut-through stream without Content-Length must NOT be committed to Edge Cache
        const noLenKeyReq = new Request(
          "https://streamkeeper.loc.cc/media/s/seg_00101.m4s?exp=9999999999&sig=abc&p=1",
        );
        const upstreamNoLen = new Response(new Uint8Array([9, 8, 7, 6]), {
          status: 200,
          headers: {
            "Content-Type": "video/iso.segment",
            "X-StreamKeeper-Media-Source": "origin-cut-through",
          },
        });
        const noLenRes = workerMod.streamWithCancelAwareEdgeCache(
          upstreamNoLen,
          noLenKeyReq,
          3600,
          fakeCache,
          fakeCtx,
        );
        assert.deepEqual([...new Uint8Array(await noLenRes.arrayBuffer())], [9, 8, 7, 6]);
        assert.equal(
          await fakeCache.match(noLenKeyReq),
          undefined,
          "unverified-length origin-cut-through must bypass Edge Cache to prevent truncation poisoning",
        );

        // (c3) Truncated response (streamedBytes < Content-Length) must error client stream AND never poison Edge Cache
        const truncKeyReq = new Request(
          "https://streamkeeper.loc.cc/media/s/seg_00102.m4s?exp=9999999999&sig=abc&p=1",
        );
        const truncStream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
            controller.close();
          },
        });
        const upstreamTrunc = new Response(truncStream, {
          status: 200,
          headers: {
            "Content-Type": "video/iso.segment",
            "Content-Length": "1024",
            "X-StreamKeeper-Media-Source": "origin-cut-through",
          },
        });
        const truncRes = workerMod.streamWithCancelAwareEdgeCache(
          upstreamTrunc,
          truncKeyReq,
          3600,
          fakeCache,
          fakeCtx,
        );
        await assert.rejects(
          () => truncRes.arrayBuffer(),
          /truncated upstream media response/,
          "truncated segment must reject browser reader instead of delivering corrupt MSE EOF",
        );
        await Promise.allSettled(waitPromises);
        assert.equal(
          await fakeCache.match(truncKeyReq),
          undefined,
          "truncated segment must never be committed to Edge Cache",
        );

        // (c4) Runtime-decoded gzip manifest (e.g. FastAPI gzip .m3u8) keeps the
        // compressed Content-Encoding/Content-Length headers on the upstream
        // Response while Workers hands decoded bytes to `upstream.body`.
        // The tee must not treat that as truncation nor cache stale encoding
        // headers alongside decoded manifest bytes.
        const gzipKeyReq = new Request(
          "https://streamkeeper.loc.cc/media/s-gzip/index.m3u8?exp=9999999999&sig=abc&p=1",
        );
        const gzipManifestText =
          "#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-PLAYLIST-TYPE:VOD\n" +
          "#EXTINF:2.0,\nseg_00000.ts\n".repeat(120) +
          "#EXT-X-ENDLIST\n";
        const gzipManifestPlain = new TextEncoder().encode(gzipManifestText);
        const gzipEncoded = zlib.gzipSync(Buffer.from(gzipManifestPlain));
        assert.ok(
          gzipManifestPlain.byteLength > 2048,
          "fixture must exceed backend gzip threshold",
        );
        assert.notEqual(gzipEncoded.byteLength, gzipManifestPlain.byteLength);
        const upstreamGzipManifest = new Response(gzipManifestPlain, {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl",
            "Content-Encoding": "gzip",
            "Content-Length": String(gzipEncoded.byteLength),
            Vary: "Accept-Encoding",
            "Cache-Control": "no-store",
            "X-StreamKeeper-Vod": "1",
          },
        });
        const gzipRes = workerMod.streamWithCancelAwareEdgeCache(
          upstreamGzipManifest,
          gzipKeyReq,
          60,
          fakeCache,
          fakeCtx,
          60,
        );
        assert.equal(gzipRes.headers.get("content-encoding"), null);
        assert.equal(gzipRes.headers.get("content-length"), null);
        assert.deepEqual(
          [...new Uint8Array(await gzipRes.arrayBuffer())],
          [...gzipManifestPlain],
          "gzip manifest must stream decoded manifest bytes instead of aborting as truncated",
        );
        await Promise.allSettled(waitPromises);
        const cachedGzipManifest = await fakeCache.match(gzipKeyReq);
        assert.ok(cachedGzipManifest, "decoded gzip manifest must commit cleanly to Edge Cache");
        assert.equal(cachedGzipManifest.headers.get("content-encoding"), null);
        assert.equal(cachedGzipManifest.headers.get("content-length"), null);
        assert.deepEqual(
          [...new Uint8Array(await cachedGzipManifest.arrayBuffer())],
          [...gzipManifestPlain],
          "Edge Cache must store plaintext manifest bytes with matching identity headers",
        );

        // (d) Signed finished VOD .m3u8 (X-StreamKeeper-Vod: 1) caches at Edge; live .m3u8 stays uncached
        const origCaches = globalThis.caches;
        const origFetchForWorker = globalThis.fetch;
        const vodManifestUrl = `https://streamkeeper.loc.cc/media/s-vod/index.m3u8?exp=${Math.floor(Date.now() / 1000) + 3600}&sig=abc&p=1`;
        const vodGzipManifestUrl = `https://streamkeeper.loc.cc/media/s-vod-gzip/index.m3u8?exp=${Math.floor(Date.now() / 1000) + 3600}&sig=abc&p=1`;
        const liveManifestUrl = `https://streamkeeper.loc.cc/media/s-live/index.m3u8?exp=${Math.floor(Date.now() / 1000) + 3600}&sig=abc&p=1`;
        const fmp4InitUrl = `https://streamkeeper.loc.cc/media/s-fmp4/init.mp4?exp=${Math.floor(Date.now() / 1000) + 3600}&sig=abc&p=1`;
        const fmp4SegUrl = `https://streamkeeper.loc.cc/media/s-fmp4/seg_00000.m4s?exp=${Math.floor(Date.now() / 1000) + 3600}&sig=abc&p=1`;
        const exportMp4Url = `https://streamkeeper.loc.cc/media/s-fmp4/final.mp4?exp=${Math.floor(Date.now() / 1000) + 3600}&sig=abc`;
        let originVodHits = 0;
        let originVodGzipHits = 0;
        let originLiveHits = 0;
        let originInitHits = 0;
        let originM4sHits = 0;
        let originFinalMp4Hits = 0;
        let originNormHits = 0;
        let normProgressiveHeader = null;
        globalThis.caches = { default: fakeCache };
        globalThis.fetch = async (target, init) => {
          const href = String(target);
          if (href.includes("/s-norm/seg_00002.m4s")) {
            originNormHits += 1;
            const reqHeaders = new Headers(init?.headers);
            normProgressiveHeader = reqHeaders.get("x-sk-progressive");
            if (href.includes("sig=tampered")) {
              return new Response("forbidden", { status: 403 });
            }
            return new Response(new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]), {
              status: 200,
              headers: { "Content-Type": "video/iso.segment" },
            });
          }
          if (href.includes("/s-vod/index.m3u8")) {
            originVodHits += 1;
            return new Response("#EXTM3U\n#EXTINF:10.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n", {
              status: 200,
              headers: {
                "Content-Type": "application/vnd.apple.mpegurl",
                "Cache-Control": "private, max-age=300",
                "X-StreamKeeper-Vod": "1",
              },
            });
          }
          if (href.includes("/s-vod-gzip/index.m3u8")) {
            originVodGzipHits += 1;
            // Mirrors FastAPI gzip middleware behind Cloudflare Workers:
            // headers describe the compressed wire payload while `fetch()` hands
            // the Worker decoded manifest bytes.
            return new Response(gzipManifestPlain, {
              status: 200,
              headers: {
                "Content-Type": "application/vnd.apple.mpegurl",
                "Content-Encoding": "gzip",
                "Content-Length": String(gzipEncoded.byteLength),
                Vary: "Accept-Encoding",
                "Cache-Control": "no-store",
                "X-StreamKeeper-Vod": "1",
              },
            });
          }
          if (href.includes("/s-live/index.m3u8")) {
            originLiveHits += 1;
            return new Response("#EXTM3U\n#EXTINF:10.0,\nseg_00000.ts\n", {
              status: 200,
              headers: {
                "Content-Type": "application/vnd.apple.mpegurl",
                "Cache-Control": "no-store",
              },
            });
          }
          if (href.includes("/s-fmp4/init.mp4")) {
            originInitHits += 1;
            return new Response(new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]), {
              status: 200,
              headers: { "Content-Type": "video/mp4" },
            });
          }
          if (href.includes("/s-fmp4/seg_00000.m4s")) {
            originM4sHits += 1;
            return new Response(new Uint8Array([0, 0, 0, 8, 0x73, 0x74, 0x79, 0x70]), {
              status: 200,
              headers: { "Content-Type": "video/iso.segment" },
            });
          }
          if (href.includes("/s-fmp4/final.mp4")) {
            originFinalMp4Hits += 1;
            return new Response(new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70]), {
              status: 200,
              headers: { "Content-Type": "video/mp4" },
            });
          }
          return new Response("not found", { status: 404 });
        };
        try {
          const workerEnv = {
            ASSETS: { fetch: async () => new Response("asset") },
            ORIGIN_URL: "https://origin.streamkeeper.loc.cc",
          };
          const vod1 = await workerMod.default.fetch(
            new Request(vodManifestUrl),
            workerEnv,
            fakeCtx,
          );
          assert.equal(vod1.status, 200);
          assert.equal(vod1.headers.get("x-streamkeeper-edge-cache"), "MISS");
          assert.match(await vod1.text(), /#EXT-X-ENDLIST/);
          await Promise.allSettled(waitPromises);

          const vod2 = await workerMod.default.fetch(
            new Request(vodManifestUrl),
            workerEnv,
            fakeCtx,
          );
          assert.equal(vod2.status, 200);
          assert.equal(vod2.headers.get("x-streamkeeper-edge-cache"), "HIT");
          assert.match(await vod2.text(), /#EXT-X-ENDLIST/);
          assert.equal(originVodHits, 1, "second VOD .m3u8 request must hit Cloudflare Edge Cache");

          // Gzip-compressed VOD manifest must survive MISS -> Edge Cache -> HIT
          // without truncation or stale Content-Encoding/Content-Length headers.
          const vodGzip1 = await workerMod.default.fetch(
            new Request(vodGzipManifestUrl),
            workerEnv,
            fakeCtx,
          );
          assert.equal(vodGzip1.status, 200);
          assert.equal(vodGzip1.headers.get("x-streamkeeper-edge-cache"), "MISS");
          assert.equal(vodGzip1.headers.get("content-encoding"), null);
          assert.equal(vodGzip1.headers.get("content-length"), null);
          assert.equal(await vodGzip1.text(), gzipManifestText);
          await Promise.allSettled(waitPromises);

          const vodGzip2 = await workerMod.default.fetch(
            new Request(vodGzipManifestUrl),
            workerEnv,
            fakeCtx,
          );
          assert.equal(vodGzip2.status, 200);
          assert.equal(vodGzip2.headers.get("x-streamkeeper-edge-cache"), "HIT");
          assert.equal(vodGzip2.headers.get("content-encoding"), null);
          assert.equal(vodGzip2.headers.get("content-length"), null);
          assert.equal(await vodGzip2.text(), gzipManifestText);
          assert.equal(
            originVodGzipHits,
            1,
            "decoded gzip VOD .m3u8 must serve subsequent requests from Edge Cache",
          );

          const live1 = await workerMod.default.fetch(
            new Request(liveManifestUrl),
            workerEnv,
            fakeCtx,
          );
          assert.equal(live1.status, 200);
          await live1.text();
          const live2 = await workerMod.default.fetch(
            new Request(liveManifestUrl),
            workerEnv,
            fakeCtx,
          );
          assert.equal(live2.status, 200);
          await live2.text();
          assert.equal(
            originLiveHits,
            2,
            "live .m3u8 without X-StreamKeeper-Vod must never be cached",
          );

          // CMAF init.mp4 and seg_00000.m4s must cache at Cloudflare Edge; final.mp4 must bypass
          const init1 = await workerMod.default.fetch(new Request(fmp4InitUrl), workerEnv, fakeCtx);
          assert.equal(init1.headers.get("x-streamkeeper-edge-cache"), "MISS");
          await init1.arrayBuffer();
          await Promise.allSettled(waitPromises);
          const init2 = await workerMod.default.fetch(new Request(fmp4InitUrl), workerEnv, fakeCtx);
          assert.equal(init2.headers.get("x-streamkeeper-edge-cache"), "HIT");
          await init2.arrayBuffer();
          assert.equal(originInitHits, 1, "CMAF init.mp4 must hit Edge Cache on second request");

          const m4s1 = await workerMod.default.fetch(new Request(fmp4SegUrl), workerEnv, fakeCtx);
          assert.equal(m4s1.headers.get("x-streamkeeper-edge-cache"), "MISS");
          await m4s1.arrayBuffer();
          await Promise.allSettled(waitPromises);
          const m4s2 = await workerMod.default.fetch(new Request(fmp4SegUrl), workerEnv, fakeCtx);
          assert.equal(m4s2.headers.get("x-streamkeeper-edge-cache"), "HIT");
          await m4s2.arrayBuffer();
          assert.equal(originM4sHits, 1, "CMAF .m4s must hit Edge Cache on second request");

          const fin1 = await workerMod.default.fetch(new Request(exportMp4Url), workerEnv, fakeCtx);
          await fin1.arrayBuffer();
          const fin2 = await workerMod.default.fetch(new Request(exportMp4Url), workerEnv, fakeCtx);
          await fin2.arrayBuffer();
          assert.equal(
            originFinalMp4Hits,
            2,
            "regular final.mp4 must not match immutable init.mp4 cache rule",
          );

          // (e) HMAC-verified canonical 7-day Edge Cache key + x-sk-progressive handshake
          const normSecret = "edge-canonical-cache-signing-secret-32c!";
          const normEnv = { ...workerEnv, MEDIA_SIGNING_SECRET: normSecret };
          // Non-range prefix grants are manifest-bound; bare p=1 is rejected.
          const signPrefix = (prefix, exp) =>
            crypto
              .createHmac("sha256", normSecret)
              .update(`prefix:${prefix}:${exp}:manifest:index.m3u8`)
              .digest("hex");
          const exp1 = Math.floor(Date.now() / 1000) + 1800;
          const exp2 = Math.floor(Date.now() / 1000) + 3600;
          const sig1 = signPrefix("s-norm", exp1);
          const sig2 = signPrefix("s-norm", exp2);
          const normUrl1 = `https://streamkeeper.loc.cc/media/s-norm/seg_00002.m4s?exp=${exp1}&sig=${sig1}&p=1&m=index.m3u8`;
          const normUrl2 = `https://streamkeeper.loc.cc/media/s-norm/seg_00002.m4s?exp=${exp2}&sig=${sig2}&p=1&m=index.m3u8`;
          const badNormUrl = `https://streamkeeper.loc.cc/media/s-norm/seg_00002.m4s?exp=${exp2}&sig=tampered&p=1&m=index.m3u8`;

          const n1 = await workerMod.default.fetch(new Request(normUrl1), normEnv, fakeCtx);
          assert.equal(n1.status, 200);
          assert.equal(n1.headers.get("x-streamkeeper-edge-cache"), "MISS");
          assert.equal(
            normProgressiveHeader,
            "1",
            "Worker must set x-sk-progressive: 1 on non-Range HLS segment fetches",
          );
          await n1.arrayBuffer();
          await Promise.allSettled(waitPromises);

          const canonicalEntry = stored.get(
            "https://streamkeeper.loc.cc/media/s-norm/seg_00002.m4s",
          );
          assert.ok(canonicalEntry, "HMAC-verified segment must store under canonical URL key");
          assert.equal(
            canonicalEntry.headers.get("cache-control"),
            "public, max-age=604800, immutable",
          );

          // Renewed exp + sig must HIT the canonical Edge Cache entry without touching origin
          const n2 = await workerMod.default.fetch(new Request(normUrl2), normEnv, fakeCtx);
          assert.equal(n2.status, 200);
          assert.equal(n2.headers.get("x-streamkeeper-edge-cache"), "HIT");
          await n2.arrayBuffer();
          assert.equal(
            originNormHits,
            1,
            "renewed signed URL must HIT canonical Edge Cache without calling origin",
          );

          // Tampered signature must NEVER hit canonical Edge Cache
          const nBad = await workerMod.default.fetch(new Request(badNormUrl), normEnv, fakeCtx);
          assert.equal(nBad.status, 403);
          assert.equal(nBad.headers.get("x-streamkeeper-edge-cache"), null);
          assert.equal(originNormHits, 2);
        } finally {
          globalThis.caches = origCaches;
          globalThis.fetch = origFetchForWorker;
        }
      } finally {
        fs.rmSync(workerProbeFile, { force: true, maxRetries: 5, retryDelay: 50 });
      }
    }

    // 14) Security audit regressions: redirect hardening, callback error sanitization & rate-limit, IP forwarding
    {
      // Control characters, missing values, and backslashes in redirect path must fall back to Home /
      assert.equal(bff.sanitizeRedirectPath(null), "/");
      assert.equal(bff.sanitizeRedirectPath("/\t/evil.example.com"), "/");
      assert.equal(bff.sanitizeRedirectPath("/targets\r\nSet-Cookie: a=1"), "/");
      assert.equal(bff.sanitizeRedirectPath("/targets\\evil.example.com"), "/");
      assert.equal(bff.sanitizeRedirectPath("/recordings?page=3"), "/recordings?page=3");

      // /bff/callback must never reflect arbitrary error_description text
      bff.resetBffRateLimits();
      const errCb = await bff.handleBffRequest(
        new Request(
          "https://streamkeeper.loc.cc/bff/callback?error=access_denied&error_description=Phishing+link+evil.com",
          { headers: { "CF-Connecting-IP": "198.51.100.77" } },
        ),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(errCb.status, 302);
      assert.equal(
        errCb.headers.get("location"),
        "https://streamkeeper.loc.cc/login?error=access_denied",
      );

      const weirdErrCb = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/callback?error=bad%20space%20error!", {
          headers: { "CF-Connecting-IP": "198.51.100.77" },
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(weirdErrCb.status, 302);
      assert.equal(
        weirdErrCb.headers.get("location"),
        "https://streamkeeper.loc.cc/login?error=oauth_error",
      );

      // /bff/callback enforces edge OAuth rate limit (30/min per IP)
      bff.resetBffRateLimits();
      for (let i = 0; i < 30; i += 1) {
        const res = await bff.handleBffRequest(
          new Request("https://streamkeeper.loc.cc/bff/callback?error=access_denied", {
            headers: { "CF-Connecting-IP": "198.51.100.88" },
          }),
          BASE_ENV,
          ORIGIN,
        );
        assert.equal(res.status, 302);
      }
      const limitedCb = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/callback?error=access_denied", {
          headers: { "CF-Connecting-IP": "198.51.100.88" },
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(limitedCb.status, 429);

      // POST /bff/login/key forwards real client IP headers to origin /api/v1/users/me
      bff.resetBffRateLimits();
      let forwardedCfIp = null;
      let forwardedXff = null;
      globalThis.fetch = async (_url, init) => {
        const hdrs = new Headers(init?.headers);
        forwardedCfIp = hdrs.get("cf-connecting-ip");
        forwardedXff = hdrs.get("x-forwarded-for");
        return new Response(JSON.stringify({ email: "ipcheck@example.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      const ipLoginRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/login/key", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
            "CF-Connecting-IP": "203.0.113.99",
            "X-Forwarded-For": "203.0.113.99",
          },
          body: JSON.stringify({ apiKey: "sk_live_ip_test" }),
        }),
        BASE_ENV,
        ORIGIN,
      );
      assert.equal(ipLoginRes.status, 200);
      assert.equal(forwardedCfIp, "203.0.113.99");
      assert.equal(forwardedXff, "203.0.113.99");
    }

    // 14) Cloudflare Workers best-practices regressions (bounded chunked webhook body + observability traces)
    {
      const bq = await import(pathToFileURL(queueProbeFile).href);
      const webhookUrl = new URL("https://streamkeeper.loc.cc/api/v1/billing/webhook/polar");
      let pulledChunks = 0;
      let cancelledEarly = false;
      const hugeChunkedStream = new ReadableStream({
        pull(controller) {
          pulledChunks += 1;
          controller.enqueue(new Uint8Array(16_384));
        },
        cancel() {
          cancelledEarly = true;
        },
      });
      const hugeReq = new Request(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: hugeChunkedStream,
        duplex: "half",
      });
      const res413 = await bq.handleEdgeBillingWebhook(hugeReq, webhookUrl, {
        POLAR_WEBHOOK_SECRET: "polar_whs_test_secret",
        BILLING_WEBHOOK_QUEUE: {
          async send() {
            throw new Error("oversized webhook must never enqueue");
          },
        },
      });
      assert.equal(res413.status, 413);
      assert.equal(cancelledEarly, true, "chunked oversized webhook stream must cancel early");
      assert.ok(
        pulledChunks <= 6,
        `expected stream to abort immediately past 64 KiB, pulled ${pulledChunks} chunks`,
      );

      const wranglerRaw = fs.readFileSync(path.resolve(root, "wrangler.jsonc"), "utf8");
      assert.match(wranglerRaw, /"traces"\s*:\s*\{[\s\S]*"enabled"\s*:\s*true/);
      assert.match(wranglerRaw, /"BILLING_MODE"\s*:\s*"hidden"/);

      // Progressive billing mode propagation via /bff/session (omitted when unset, forwarded when valid)
      const hiddenRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        { ...BASE_ENV, BILLING_MODE: "hidden" },
        ORIGIN,
      );
      assert.equal(hiddenRes.status, 200);
      assert.equal((await hiddenRes.json()).billingMode, "hidden");

      const betaRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        { ...BASE_ENV, BILLING_MODE: "BETA" },
        ORIGIN,
      );
      assert.equal(betaRes.status, 200);
      assert.equal((await betaRes.json()).billingMode, "beta");

      const enabledUnconfiguredRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        { ...BASE_ENV, BFF_COOKIE_SECRET: undefined, BILLING_MODE: "enabled" },
        ORIGIN,
      );
      assert.equal(enabledUnconfiguredRes.status, 200);
      assert.equal((await enabledUnconfiguredRes.json()).billingMode, "enabled");

      const invalidModeRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        { ...BASE_ENV, BILLING_MODE: "bogus" },
        ORIGIN,
      );
      assert.equal(invalidModeRes.status, 200);
      assert.equal("billingMode" in (await invalidModeRes.json()), false);
    }

    // 15) Durable KV & R2 fallback uptime state across simulated isolate resets
    {
      const uptime = await import(pathToFileURL(uptimeProbeFile).href);
      const kvMap = new Map();
      let kvPuts = 0;
      const fakeKv = {
        async get(k) {
          return kvMap.has(k) ? kvMap.get(k) : null;
        },
        async put(k, v) {
          kvPuts += 1;
          kvMap.set(k, v);
        },
      };

      const sentAlerts = [];
      let originHealthy = false;
      globalThis.fetch = async (url, init) => {
        const s = String(url);
        if (s.includes("api.telegram.org")) {
          sentAlerts.push(JSON.parse(String(init?.body ?? "{}")).text);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (!originHealthy) return new Response("err", { status: 502 });
        return new Response(JSON.stringify({ status: s.endsWith("/readyz") ? "ready" : "ok" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      const uptimeEnv = {
        ORIGIN_URL: ORIGIN.toString(),
        UPTIME_TELEGRAM_BOT_TOKEN: "123:bot",
        UPTIME_TELEGRAM_CHAT_ID: "-1001",
        UPTIME_ALERT_COOLDOWN_SECONDS: "900",
        SK_EDGE_STATE: fakeKv,
      };
      uptime.resetUptimeMonitorState();
      const t0 = 1_700_000_000_000;
      const r1 = await uptime.runEdgeUptimeCheck(uptimeEnv, ORIGIN, t0);
      assert.equal(r1.healthy, false);
      assert.equal(r1.alertKind, "down");
      assert.equal(r1.stateStore, "kv");

      // Simulate isolate recycle: wipe in-memory globals; cooldown must still suppress duplicate DOWN!
      uptime.resetUptimeMonitorState();
      const r2 = await uptime.runEdgeUptimeCheck(uptimeEnv, ORIGIN, t0 + 300_000);
      assert.equal(r2.alertSent, false, "KV-backed cooldown must survive isolate restart");

      // Simulate another isolate recycle + origin recovery -> must send RECOVERED notice!
      uptime.resetUptimeMonitorState();
      originHealthy = true;
      const r3 = await uptime.runEdgeUptimeCheck(uptimeEnv, ORIGIN, t0 + 600_000);
      assert.equal(r3.healthy, true);
      assert.equal(r3.alertKind, "recovered");
      const putsAfterRecover = kvPuts;

      // Subsequent healthy tick must NOT burn KV write quota
      const r4 = await uptime.runEdgeUptimeCheck(uptimeEnv, ORIGIN, t0 + 900_000);
      assert.equal(r4.healthy, true);
      assert.equal(kvPuts, putsAfterRecover, "healthy steady-state tick must not write KV");
      assert.equal(sentAlerts.length, 2);

      // R2 fallback when KV is unbound
      const r2Store = new Map();
      const fakeR2 = {
        async get(k) {
          if (!r2Store.has(k)) return null;
          const txt = r2Store.get(k);
          return {
            body: new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode(txt));
                c.close();
              },
            }),
            async text() {
              return txt;
            },
          };
        },
        async put(k, v) {
          r2Store.set(k, v);
        },
      };
      originHealthy = false;
      uptime.resetUptimeMonitorState();
      const r2Env = { ...uptimeEnv, SK_EDGE_STATE: undefined, R2_ASSETS: fakeR2 };
      const d1 = await uptime.runEdgeUptimeCheck(r2Env, ORIGIN, t0 + 1_200_000);
      assert.equal(d1.stateStore, "r2");
      assert.equal(d1.alertKind, "down");
      uptime.resetUptimeMonitorState();
      originHealthy = true;
      const d2 = await uptime.runEdgeUptimeCheck(r2Env, ORIGIN, t0 + 1_500_000);
      assert.equal(d2.alertKind, "recovered");
    }

    // 16) Edge KV session revocation on logout & email banlist enforcement
    {
      const kvMap = new Map();
      const fakeKv = {
        async get(k) {
          return kvMap.has(k) ? kvMap.get(k) : null;
        },
        async put(k, v) {
          kvMap.set(k, v);
        },
      };
      const kvEnv = { ...BASE_ENV, SK_EDGE_STATE: fakeKv };
      bff.resetBffRateLimits();

      const sealed = await bff.sealJson(
        {
          mode: "api_key",
          token: "sk_live_revoke",
          email: "user@example.com",
          exp: 9_999_999_999,
          createdAt: Math.floor(Date.now() / 1000),
        },
        SECRET,
      );
      const cookieHeader = `__Host-sk_session=${sealed}`;

      // Valid before logout
      const okProxy = await bff.prepareBffApiProxy(
        new Request("https://streamkeeper.loc.cc/api/v1/targets", {
          headers: { Cookie: cookieHeader },
        }),
        new URL("https://streamkeeper.loc.cc/api/v1/targets"),
        kvEnv,
      );
      assert.equal(okProxy.errorResponse, undefined);
      assert.equal(okProxy.headers.get("authorization"), "Bearer sk_live_revoke");

      // Logout revokes the cookie at Edge KV
      const logoutRes = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/logout", {
          method: "POST",
          headers: {
            Cookie: cookieHeader,
            Origin: "https://streamkeeper.loc.cc",
            "X-Requested-With": "StreamKeeper",
          },
        }),
        kvEnv,
        ORIGIN,
      );
      assert.equal(logoutRes.status, 200);

      // Replaying old cookie after logout is rejected immediately at Edge with 401
      const revokedProxy = await bff.prepareBffApiProxy(
        new Request("https://streamkeeper.loc.cc/api/v1/targets", {
          headers: { Cookie: cookieHeader },
        }),
        new URL("https://streamkeeper.loc.cc/api/v1/targets"),
        kvEnv,
      );
      assert.equal(revokedProxy.errorResponse?.status, 401);

      // Banned email in KV is rejected with 403 at Edge
      const emailHash = crypto.createHash("sha256").update("banned@example.com").digest("hex");
      kvMap.set(`ban:email:${emailHash}`, "1");
      const bannedCookie = `__Host-sk_session=${await bff.sealJson(
        {
          mode: "api_key",
          token: "sk_banned",
          email: "Banned@Example.com",
          exp: 9_999_999_999,
          createdAt: Math.floor(Date.now() / 1000),
        },
        SECRET,
      )}`;
      const bannedProxy = await bff.prepareBffApiProxy(
        new Request("https://streamkeeper.loc.cc/api/v1/targets", {
          headers: { Cookie: bannedCookie },
        }),
        new URL("https://streamkeeper.loc.cc/api/v1/targets"),
        kvEnv,
      );
      assert.equal(bannedProxy.errorResponse?.status, 403);
    }

    // 17) R2 Edge hot-tier segments (with range-bound clip signing parity) & direct export MP4 Range 206
    {
      const r2Mod = await import(pathToFileURL(r2ProbeFile).href);
      const mediaSecret = "edge-media-hmac-secret-123456";
      const futureExp = Math.floor(Date.now() / 1000) + 3600;
      const signMsg = (msg) => crypto.createHmac("sha256", mediaSecret).update(msg).digest("hex");

      const blobs = new Map([
        ["hot/sess1/seg_00001.ts", new Uint8Array([0x47, 0x40, 0x00, 0x10])],
        [
          "hot/sess1/seg_00001.m4s",
          new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x73, 0x74, 0x79, 0x70]),
        ],
        ["hot/sess1/init.mp4", new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])],
        ["exports/job12345678.mp4", new TextEncoder().encode("0123456789abcdef")],
      ]);
      const mockR2 = {
        async get(key, opts) {
          const buf = blobs.get(key);
          if (!buf) return null;
          const slice = opts?.range
            ? buf.subarray(opts.range.offset, opts.range.offset + opts.range.length)
            : buf;
          return {
            size: buf.byteLength,
            etag: `"etag-${key}"`,
            body: new ReadableStream({
              start(c) {
                c.enqueue(slice);
                c.close();
              },
            }),
          };
        },
      };
      const r2Env = { R2_ASSETS: mockR2, MEDIA_SIGNING_SECRET: mediaSecret };

      // Virtual clip range-bound signature (p=1&r=0-2&m=clip_a.m3u8)
      const clipSig = signMsg(`prefix:sess1:${futureExp}:0-2:clip_a.m3u8`);
      const hotUrl = new URL(
        `https://streamkeeper.loc.cc/media/sess1/seg_00001.ts?exp=${futureExp}&sig=${clipSig}&p=1&r=0-2&m=clip_a.m3u8`,
      );
      const hotRes = await r2Mod.tryServeSignedR2Asset(new Request(hotUrl), hotUrl, r2Env);
      assert.equal(hotRes?.status, 200);
      assert.equal(hotRes?.headers.get("x-streamkeeper-media-source"), "r2-hot-edge");
      assert.equal(hotRes?.headers.get("content-type"), "video/mp2t");

      // CMAF fMP4 hot-tier segment (.m4s) + init.mp4 under same clip range signature
      const hotM4sUrl = new URL(
        `https://streamkeeper.loc.cc/media/sess1/seg_00001.m4s?exp=${futureExp}&sig=${clipSig}&p=1&r=0-2&m=clip_a.m3u8`,
      );
      const hotM4sRes = await r2Mod.tryServeSignedR2Asset(new Request(hotM4sUrl), hotM4sUrl, r2Env);
      assert.equal(hotM4sRes?.status, 200);
      assert.equal(hotM4sRes?.headers.get("x-streamkeeper-media-source"), "r2-hot-edge");
      assert.equal(hotM4sRes?.headers.get("content-type"), "video/iso.segment");

      const hotInitUrl = new URL(
        `https://streamkeeper.loc.cc/media/sess1/init.mp4?exp=${futureExp}&sig=${clipSig}&p=1&r=0-2&m=clip_a.m3u8`,
      );
      const hotInitRes = await r2Mod.tryServeSignedR2Asset(
        new Request(hotInitUrl),
        hotInitUrl,
        r2Env,
      );
      assert.equal(hotInitRes?.status, 200);
      assert.equal(hotInitRes?.headers.get("x-streamkeeper-media-source"), "r2-hot-edge");
      assert.equal(hotInitRes?.headers.get("content-type"), "video/mp4");

      // Out-of-range .m4s segment must be 403
      const outM4sUrl = new URL(
        `https://streamkeeper.loc.cc/media/sess1/seg_00005.m4s?exp=${futureExp}&sig=${clipSig}&p=1&r=0-2&m=clip_a.m3u8`,
      );
      const outM4sRes = await r2Mod.tryServeSignedR2Asset(new Request(outM4sUrl), outM4sUrl, r2Env);
      assert.equal(outM4sRes?.status, 403);

      // Arbitrary .mp4 is never allowed as a hot segment or under clip range signature
      assert.equal(r2Mod.resolveR2EdgeAsset("sess1/final.mp4"), null);
      assert.equal(
        await r2Mod.verifySignedMediaAtEdge(
          new URL(
            `https://streamkeeper.loc.cc/media/sess1/final.mp4?exp=${futureExp}&sig=${clipSig}&p=1&r=0-2&m=clip_a.m3u8`,
          ),
          "sess1/final.mp4",
          mediaSecret,
        ),
        false,
      );

      // Out-of-range segment with same clip signature must be 403
      const outRangeUrl = new URL(
        `https://streamkeeper.loc.cc/media/sess1/seg_00005.ts?exp=${futureExp}&sig=${clipSig}&p=1&r=0-2&m=clip_a.m3u8`,
      );
      const outRes = await r2Mod.tryServeSignedR2Asset(
        new Request(outRangeUrl),
        outRangeUrl,
        r2Env,
      );
      assert.equal(outRes?.status, 403);

      // Prefix signature combined with dl=1 must be rejected (matches signing.py)
      const dlPrefixUrl = new URL(
        `https://streamkeeper.loc.cc/media/sess1/seg_00001.ts?exp=${futureExp}&sig=${clipSig}&p=1&dl=1&r=0-2&m=clip_a.m3u8`,
      );
      const dlPrefixRes = await r2Mod.tryServeSignedR2Asset(
        new Request(dlPrefixUrl),
        dlPrefixUrl,
        r2Env,
      );
      assert.equal(dlPrefixRes?.status, 403);

      // Finding 18: validly-signed segments beyond the mirrored early window
      // (default 2) must skip R2 entirely (null -> origin), not probe it.
      const beyondSig = signMsg(`prefix:sess1:${futureExp}:0-9`);
      let beyondProbes = 0;
      const countingR2 = {
        async head(key) {
          beyondProbes += 1;
          return mockR2.get(key);
        },
        async get(key, opts) {
          beyondProbes += 1;
          return mockR2.get(key, opts);
        },
      };
      const beyondUrl = new URL(
        `https://streamkeeper.loc.cc/media/sess1/seg_00005.ts?exp=${futureExp}&sig=${beyondSig}&p=1&r=0-9`,
      );
      const beyondRes = await r2Mod.tryServeSignedR2Asset(new Request(beyondUrl), beyondUrl, {
        R2_ASSETS: countingR2,
        MEDIA_SIGNING_SECRET: mediaSecret,
      });
      assert.equal(beyondRes, null);
      assert.equal(beyondProbes, 0);
      // With a raised mirror window the same segment IS served from R2 when present.
      blobs.set("hot/sess1/seg_00005.ts", new Uint8Array([0x47, 0x40, 0x00, 0x11]));
      const raisedRes = await r2Mod.tryServeSignedR2Asset(new Request(beyondUrl), beyondUrl, {
        R2_ASSETS: countingR2,
        MEDIA_SIGNING_SECRET: mediaSecret,
        R2_HOT_EARLY_SEGMENTS: "10",
      });
      assert.equal(raisedRes?.status, 200);
      assert.equal(raisedRes?.headers.get("x-streamkeeper-media-source"), "r2-hot-edge");

      // R2_SEGMENT_MODE=full serves ANY mirrored segment from R2 regardless of
      // R2_HOT_EARLY_SEGMENTS (backend full mirror + edge full serve).
      const fullRes = await r2Mod.tryServeSignedR2Asset(new Request(beyondUrl), beyondUrl, {
        R2_ASSETS: countingR2,
        MEDIA_SIGNING_SECRET: mediaSecret,
        R2_SEGMENT_MODE: "full",
        R2_HOT_EARLY_SEGMENTS: "2",
      });
      assert.equal(fullRes?.status, 200);
      assert.equal(fullRes?.headers.get("x-streamkeeper-media-source"), "r2-hot-edge");
      assert.deepEqual(
        Array.from(new Uint8Array(await fullRes.arrayBuffer())),
        [0x47, 0x40, 0x00, 0x11],
      );

      // R2_SEGMENT_MODE=off skips R2 entirely (null -> VPS origin) with zero probes.
      beyondProbes = 0;
      const offRes = await r2Mod.tryServeSignedR2Asset(new Request(beyondUrl), beyondUrl, {
        R2_ASSETS: countingR2,
        MEDIA_SIGNING_SECRET: mediaSecret,
        R2_SEGMENT_MODE: "off",
      });
      assert.equal(offRes, null);
      assert.equal(beyondProbes, 0);
      const offEarlyRes = await r2Mod.tryServeSignedR2Asset(new Request(hotUrl), hotUrl, {
        R2_ASSETS: countingR2,
        MEDIA_SIGNING_SECRET: mediaSecret,
        R2_SEGMENT_MODE: "off",
      });
      assert.equal(offEarlyRes, null);
      assert.equal(beyondProbes, 0);

      // Unknown mode value falls back to "early" behavior (seg_00005 beyond limit -> skip).
      beyondProbes = 0;
      const unknownModeRes = await r2Mod.tryServeSignedR2Asset(new Request(beyondUrl), beyondUrl, {
        R2_ASSETS: countingR2,
        MEDIA_SIGNING_SECRET: mediaSecret,
        R2_SEGMENT_MODE: "bogus",
        R2_HOT_EARLY_SEGMENTS: "2",
      });
      assert.equal(unknownModeRes, null);
      assert.equal(beyondProbes, 0);

      // Direct R2 export MP4 with HTTP Range 206 + Content-Disposition
      const expSig = signMsg(`exports/job12345678.mp4:${futureExp}:1`);
      const expUrl = new URL(
        `https://streamkeeper.loc.cc/media/exports/job12345678.mp4?exp=${futureExp}&sig=${expSig}&dl=1`,
      );
      const expRes = await r2Mod.tryServeSignedR2Asset(
        new Request(expUrl, { headers: { Range: "bytes=2-5" } }),
        expUrl,
        r2Env,
      );
      assert.equal(expRes?.status, 206);
      assert.equal(expRes?.headers.get("content-range"), "bytes 2-5/16");
      assert.equal(expRes?.headers.get("x-streamkeeper-media-source"), "r2-export-edge");
      assert.match(
        expRes?.headers.get("content-disposition") ?? "",
        /attachment; filename="job12345678\.mp4"/,
      );
      assert.equal(await expRes?.text(), "2345");

      // When R2 bucket implements head(), Range requests must NOT issue an un-ranged full GET
      let headCalls = 0;
      let fullGetCalls = 0;
      let rangedGetCalls = 0;
      const headAwareR2 = {
        async head(key) {
          headCalls += 1;
          const buf = blobs.get(key);
          if (!buf) return null;
          return { size: buf.byteLength, etag: `"etag-${key}"` };
        },
        async get(key, opts) {
          if (opts?.range) rangedGetCalls += 1;
          else fullGetCalls += 1;
          return mockR2.get(key, opts);
        },
      };
      const rangeFastRes = await r2Mod.tryServeSignedR2Asset(
        new Request(expUrl, { headers: { Range: "bytes=4-7" } }),
        expUrl,
        { R2_ASSETS: headAwareR2, MEDIA_SIGNING_SECRET: mediaSecret },
      );
      assert.equal(rangeFastRes?.status, 206);
      assert.equal(await rangeFastRes?.text(), "4567");
      assert.equal(headCalls, 1);
      assert.equal(fullGetCalls, 0);
      assert.equal(rangedGetCalls, 1);
    }

    // 14) Edge Geo-Blocking (BLOCKED_COUNTRIES="VN") + owner bypass (cookie & IP) + origin HMAC
    {
      const geoMod = await import(pathToFileURL(geoProbeFile).href);
      const geoWorkerSrc = fs
        .readFileSync(path.resolve(root, "worker.ts"), "utf8")
        .replace("./worker-ads-revenue", "./__worker_ads_revenue_probe.mjs")
        .replace("./worker-ads", "./__worker_ads_probe.mjs")
        .replace("./worker-vast", "./__worker_vast_probe.mjs")
        .replace("./worker-bff", "./__worker_bff_probe.mjs")
        .replace("./worker-billing-queue", "./__worker_billing_queue_probe.mjs")
        .replace("./worker-geo", "./__worker_geo_probe.mjs")
        .replace("./worker-r2", "./__worker_r2_probe.mjs")
        .replace("./worker-seo", "./__worker_seo_probe.mjs")
        .replace("./worker-uptime", "./__worker_uptime_probe.mjs");
      const geoWorkerJs = ts.transpileModule(geoWorkerSrc, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const geoWorkerFile = path.resolve(probeDir, "__worker_geo_main_probe.mjs");
      fs.writeFileSync(geoWorkerFile, geoWorkerJs);
      try {
        const w = await import(pathToFileURL(geoWorkerFile).href);
        const capturedHeaders = [];
        globalThis.fetch = async (input, init) => {
          const reqHeaders = new Headers(
            init?.headers || (input instanceof Request ? input.headers : undefined),
          );
          capturedHeaders.push(reqHeaders);
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        };
        const geoEnv = {
          ASSETS: {
            async fetch() {
              return new Response("<html>SPA</html>", {
                status: 200,
                headers: { "Content-Type": "text/html" },
              });
            },
          },
          ORIGIN_URL: "https://origin.internal.test",
          BFF_COOKIE_SECRET: "super-secret-32-byte-key-for-edge-bff-tests!",
          BLOCKED_COUNTRIES: "VN",
          GEO_BYPASS_SECRET: "owner-bypass-secret-at-least-24-chars!",
          GEO_BYPASS_IPS: "203.0.113.99",
          MEDIA_SIGNING_SECRET: "shared-origin-signing-secret-32chars!",
        };

        // (a) VN visitor on HTML page -> 451 HTML with neutral region-unavailable message
        const vnHtml = await w.default.fetch(
          new Request("https://app.example.com/login", {
            headers: { "CF-IPCountry": "VN", Accept: "text/html" },
          }),
          geoEnv,
        );
        assert.equal(vnHtml.status, 451);
        assert.match(vnHtml.headers.get("content-type") || "", /text\/html/);
        const vnHtmlBody = await vnHtml.text();
        assert.match(vnHtmlBody, /Not Available in Your Region/);
        assert.doesNotMatch(vnHtmlBody, /Vietnam|\(VN\)/i);

        // (b) VN visitor on API route -> 451 JSON
        const vnApi = await w.default.fetch(
          new Request("https://app.example.com/api/v1/users/me", {
            headers: { "CF-IPCountry": "VN" },
          }),
          geoEnv,
        );
        assert.equal(vnApi.status, 451);
        const vnApiJson = await vnApi.json();
        assert.equal(vnApiJson.code, "region_blocked");
        assert.equal(vnApiJson.country, "VN");

        // (c) /healthz remains exempt even from VN
        const vnHealth = await w.default.fetch(
          new Request("https://app.example.com/healthz", {
            headers: { "CF-IPCountry": "VN" },
          }),
          geoEnv,
        );
        assert.equal(vnHealth.status, 200);

        // (d) Non-VN visitor (FR) passes cleanly without bypass token
        capturedHeaders.length = 0;
        const frHtml = await w.default.fetch(
          new Request("https://app.example.com/login", {
            headers: { "CF-IPCountry": "FR", Accept: "text/html" },
          }),
          geoEnv,
        );
        assert.equal(frHtml.status, 200);
        assert.equal(await frHtml.text(), "<html>SPA</html>");

        // (e) Wrong unlock key returns 451 (does not leak secret configuration)
        const badUnlock = await w.default.fetch(
          new Request("https://app.example.com/bff/geo-unlock?key=wrong-key", {
            headers: { "CF-IPCountry": "VN" },
          }),
          geoEnv,
        );
        assert.equal(badUnlock.status, 451, "GET geo-unlock (secret in query) is rejected");
        const badPostUnlock = await w.default.fetch(
          new Request("https://app.example.com/bff/geo-unlock", {
            method: "POST",
            headers: { "CF-IPCountry": "VN", "Content-Type": "application/json" },
            body: JSON.stringify({ key: "wrong-key" }),
          }),
          geoEnv,
        );
        assert.equal(badPostUnlock.status, 451);

        // (f) Valid unlock key sets HttpOnly __Host-sk_geo_bypass cookie & redirects to /login
        const goodUnlock = await w.default.fetch(
          new Request("https://app.example.com/bff/geo-unlock", {
            method: "POST",
            headers: { "CF-IPCountry": "VN", "Content-Type": "application/json" },
            body: JSON.stringify({ key: geoEnv.GEO_BYPASS_SECRET }),
          }),
          geoEnv,
        );
        assert.equal(goodUnlock.status, 200);
        assert.equal(goodUnlock.headers.get("referrer-policy"), "no-referrer");
        const setCookie = goodUnlock.headers.get("set-cookie") || "";
        assert.match(setCookie, /__Host-sk_geo_bypass=\d+\.[a-f0-9]{32}\.[a-f0-9]{64}/);
        assert.match(setCookie, /Max-Age=604800/, "geo bypass cookie is 7 days");
        const cookiePair = setCookie.split(";")[0];

        // (g) Subsequent VN request with valid bypass cookie passes & signs X-SK-Geo-Bypass for origin
        capturedHeaders.length = 0;
        const bypassedApi = await w.default.fetch(
          new Request("https://app.example.com/api/v1/billing/plans", {
            headers: {
              "CF-IPCountry": "VN",
              Cookie: cookiePair,
              "X-SK-Geo-Bypass": "spoofed-client-header",
            },
          }),
          geoEnv,
        );
        assert.equal(bypassedApi.status, 200);
        assert.equal(capturedHeaders.length, 1);
        const sentBypass = capturedHeaders[0].get("x-sk-geo-bypass") || "";
        assert.match(sentBypass, /^\d+\.[a-f0-9]{64}$/);
        assert.notEqual(sentBypass, "spoofed-client-header");

        // (h) GEO_BYPASS_IPS allows operator IP from VN
        const ipBypassHtml = await w.default.fetch(
          new Request("https://app.example.com/", {
            headers: { "CF-IPCountry": "VN", "CF-Connecting-IP": "203.0.113.99" },
          }),
          geoEnv,
        );
        assert.equal(ipBypassHtml.status, 200);

        // (h2) Logout with operator __Host-sk_geo_bypass cookie must NOT emit Clear-Site-Data: "cookies"
        //      (otherwise logging out from Admin would immediately wipe the operator's geo-bypass cookie!)
        const bypassLogoutRes = await w.default.fetch(
          new Request("https://app.example.com/bff/logout", {
            method: "POST",
            headers: {
              "CF-IPCountry": "VN",
              Origin: "https://app.example.com",
              "X-Requested-With": "StreamKeeper",
              Cookie: `${cookiePair}; __Host-sk_session=dummy`,
            },
          }),
          geoEnv,
        );
        assert.equal(bypassLogoutRes.status, 200);
        assert.doesNotMatch(
          bypassLogoutRes.headers.get("clear-site-data") || "",
          /"cookies"/,
          "logout with geo-bypass cookie must preserve __Host-sk_geo_bypass",
        );
        assert.ok(
          getSetCookies(bypassLogoutRes).some((c) => /^__Host-sk_session=;.*Max-Age=0/i.test(c)),
          "logout must still explicitly expire __Host-sk_session",
        );

        // (i) /bff/geo-lock clears bypass cookie
        const lockRes = await w.default.fetch(
          new Request("https://app.example.com/bff/geo-lock", {
            method: "POST",
            headers: { "CF-IPCountry": "VN", Cookie: cookiePair },
          }),
          geoEnv,
        );
        assert.equal(lockRes.status, 200);
        assert.match(lockRes.headers.get("set-cookie") || "", /Max-Age=0/);
        assert.ok(typeof geoMod.signOriginGeoBypassToken === "function");

        // 15) Deleted-user upstream 401 + X-SK-Clear-Session wipes BFF cookie, revokes KV + Google RT,
        //     and preserves immutable createdAt across silent refreshes.
        bff.resetBffRateLimits();
        const kvMap = new Map();
        const mockKv = {
          async get(k) {
            return kvMap.has(k) ? kvMap.get(k) : null;
          },
          async put(k, v) {
            kvMap.set(k, v);
          },
        };
        const revEnv = {
          ...geoEnv,
          BLOCKED_COUNTRIES: "",
          GOOGLE_CLIENT_ID: "639804421045-rev.apps.googleusercontent.com",
          GOOGLE_CLIENT_SECRET: "GOCSPX-rev-secret",
          SK_EDGE_STATE: mockKv,
        };
        const originalCreatedAt = Math.floor(Date.now() / 1000) - 600;
        const expiringIdToken = makeFakeJwt({
          iss: "https://accounts.google.com",
          sub: "100200300",
          email: "deleted@gmail.com",
          iat: originalCreatedAt,
        });
        const refreshedIdToken = makeFakeJwt({
          iss: "https://accounts.google.com",
          sub: "100200300",
          email: "deleted@gmail.com",
          iat: Math.floor(Date.now() / 1000) + 10,
        });
        const expiringCookieVal = await bff.sealJson(
          {
            mode: "google",
            token: expiringIdToken,
            idToken: expiringIdToken,
            refreshToken: "1//rt_deleted_user",
            email: "deleted@gmail.com",
            exp: Math.floor(Date.now() / 1000) + 30,
            createdAt: originalCreatedAt,
          },
          revEnv.BFF_COOKIE_SECRET,
        );

        let sentSessionMeta = null;
        let revokedGoogleRt = null;
        let originHitCount = 0;
        globalThis.fetch = async (input, init) => {
          const targetUrl = String(input);
          if (targetUrl === "https://oauth2.googleapis.com/token") {
            return new Response(JSON.stringify({ id_token: refreshedIdToken, expires_in: 3600 }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (targetUrl === "https://oauth2.googleapis.com/revoke") {
            revokedGoogleRt = new URLSearchParams(String(init?.body)).get("token");
            return new Response("", { status: 200 });
          }
          originHitCount += 1;
          const h = new Headers(init?.headers);
          sentSessionMeta = h.get("x-sk-session-meta");
          return new Response(JSON.stringify({ detail: "Account has been deleted." }), {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "X-SK-Clear-Session": "1",
            },
          });
        };

        const kickedRes = await w.default.fetch(
          new Request("https://app.example.com/api/v1/users/me", {
            headers: {
              Cookie: `__Host-sk_session=${expiringCookieVal}`,
              "X-SK-Session-Meta": "9999999999.spoofed",
            },
          }),
          revEnv,
        );
        assert.equal(kickedRes.status, 401);
        assert.equal(kickedRes.headers.get("x-sk-clear-session"), "1");
        assert.equal(originHitCount, 1);
        assert.ok(
          sentSessionMeta && sentSessionMeta.startsWith(`${originalCreatedAt}.`),
          `expected X-SK-Session-Meta to preserve original createdAt=${originalCreatedAt}, got ${sentSessionMeta}`,
        );
        const expectedMetaSig = crypto
          .createHmac("sha256", revEnv.MEDIA_SIGNING_SECRET)
          .update(`sk-sess-meta:${originalCreatedAt}`)
          .digest("hex");
        assert.equal(sentSessionMeta, `${originalCreatedAt}.${expectedMetaSig}`);
        assert.equal(revokedGoogleRt, "1//rt_deleted_user");
        const kickedCookies = getSetCookies(kickedRes);
        assert.ok(
          kickedCookies.some((c) => /^__Host-sk_session=;.*Max-Age=0/i.test(c)),
          `expected __Host-sk_session cleared with Max-Age=0, got ${JSON.stringify(kickedCookies)}`,
        );
        assert.ok(
          !kickedCookies.some((c) => /^__Host-sk_session=[^;]/.test(c)),
          "must NOT emit a refreshed session cookie when upstream rejected with X-SK-Clear-Session: 1",
        );
        assert.equal(kvMap.size, 1, "revoked session digest must be written to SK_EDGE_STATE KV");

        // Replaying the same cookie now hits Edge KV revocation directly without calling origin
        const replayRes = await w.default.fetch(
          new Request("https://app.example.com/api/v1/users/me", {
            headers: { Cookie: `__Host-sk_session=${expiringCookieVal}` },
          }),
          revEnv,
        );
        assert.equal(replayRes.status, 401);
        assert.equal(replayRes.headers.get("x-sk-clear-session"), "1");
        assert.equal(originHitCount, 1, "KV-revoked cookie must not reach origin");

        // 15b) End-to-end Worker SafeFrame lockdown, dynamic SPA frame-src & geo-aware /bff/session
        const safeWorkerEnv = {
          ...revEnv,
          ADS_ENABLED: "true",
          ADS_FRAME_ORIGIN: "https://ads.streamkeeper.loc.cc",
          ADS_ADSTERRA_HOST: "bicea.org/22",
          ADS_ADSTERRA_BANNER_KEY: "a1b2c3d4e5f6a7b8c9d0e1f2",
          ASSETS: {
            async fetch() {
              return new Response("<!doctype html><html></html>", {
                status: 200,
                headers: {
                  "Content-Type": "text/html; charset=utf-8",
                  "Content-Security-Policy":
                    "default-src 'self'; frame-src 'self' https://challenges.cloudflare.com; object-src 'none'",
                },
              });
            },
          },
        };
        const spaHtmlRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/targets", {
            headers: { "CF-IPCountry": "US" },
          }),
          safeWorkerEnv,
        );
        assert.equal(spaHtmlRes.status, 200);
        assert.match(
          spaHtmlRes.headers.get("content-security-policy") ?? "",
          /frame-src 'self' https:\/\/challenges\.cloudflare\.com https:\/\/ads\.streamkeeper\.loc\.cc;/,
          "Worker must append ONLY the configured SafeFrame origin to SPA HTML frame-src",
        );

        const usSessRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/bff/session", {
            headers: { "CF-IPCountry": "US" },
          }),
          safeWorkerEnv,
        );
        const usSessBody = await usSessRes.json();
        assert.equal(usSessBody.ads?.requiresConsent, false);
        assert.equal(usSessBody.ads?.frameOrigin, "https://ads.streamkeeper.loc.cc");

        const frSessRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/bff/session", {
            headers: { "CF-IPCountry": "FR" },
          }),
          safeWorkerEnv,
        );
        const frSessBody = await frSessRes.json();
        assert.equal(frSessBody.ads?.requiresConsent, true);

        const sfRootRes = await w.default.fetch(
          new Request("https://ads.streamkeeper.loc.cc/", {
            headers: { "CF-IPCountry": "US" },
          }),
          safeWorkerEnv,
        );
        assert.equal(sfRootRes.status, 404, "SafeFrame host must block SPA root");

        const sfFrameRes = await w.default.fetch(
          new Request(
            "https://ads.streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=banner&theme=dark",
            { headers: { "CF-IPCountry": "US" } },
          ),
          safeWorkerEnv,
        );
        assert.equal(sfFrameRes.status, 200);
        assert.equal(sfFrameRes.headers.get("x-frame-options"), null);
        assert.match(
          sfFrameRes.headers.get("content-security-policy") ?? "",
          /frame-ancestors 'self' https:\/\/streamkeeper\.loc\.cc/,
        );
      } finally {
        fs.rmSync(geoWorkerFile, { force: true, maxRetries: 5, retryDelay: 50 });
      }
    }

    // 16) Edge Ads: isolated /bff/ad-frame CSP, dark-mode color-scheme, SafeFrame, Native Banner & geo-consent
    {
      const adsMod = await import(pathToFileURL(adsProbeFile).href);
      const adsClientMod = await import(pathToFileURL(adsClientProbeFile).href);

      // Unconfigured or explicitly disabled -> null (zero runtime overhead, unchanged /bff/session)
      assert.equal(adsMod.getPublicAdsConfig({}), null);
      assert.equal(
        adsMod.getPublicAdsConfig({ ADS_ENABLED: "false", ADS_AADS_BANNER_ID: "2345678" }),
        null,
      );

      const adEnv = {
        ADS_ENABLED: "true",
        ADS_AADS_BANNER_ID: "2345678",
        ADS_AADS_RECT_ID: "2345679",
        ADS_ADSTERRA_HOST: "www.highperformanceformat.com",
        ADS_ADSTERRA_BANNER_KEY: "0123456789abcdef0123456789abcdef",
        ADS_ADSTERRA_MOBILE_KEY: "fedcba9876543210fedcba9876543210",
        ADS_ADSTERRA_RECT_KEY: "abcdef0123456789abcdef0123456789",
        ADS_SPONSOR_URL: "https://partner.example.com/?ref=sk",
        ADS_SPONSOR_TITLE: "EU Cloud Archive",
        ADS_SPONSOR_DESC: "Fast cloud backup",
        ADS_SPONSOR_CTA: "Try free",
        ADS_RENEW_GATE_SECONDS: "6",
        ADS_EXPORT_GATE_SECONDS: "4",
        ADS_TXT: "example.com, pub-123, DIRECT\\nother.com, pub-456, RESELLER",
      };

      // Geo-aware GDPR consent: EEA/UK/CH & unknown default to true; non-EEA (US, JP, SG) -> false
      assert.equal(adsMod.requiresAdConsentForCountry("FR"), true);
      assert.equal(adsMod.requiresAdConsentForCountry("DE"), true);
      assert.equal(adsMod.requiresAdConsentForCountry("GB"), true);
      assert.equal(adsMod.requiresAdConsentForCountry("CH"), true);
      assert.equal(adsMod.requiresAdConsentForCountry("NO"), true);
      assert.equal(adsMod.requiresAdConsentForCountry(null), true);
      assert.equal(adsMod.requiresAdConsentForCountry("US"), false);
      assert.equal(adsMod.requiresAdConsentForCountry("JP"), false);
      assert.equal(adsMod.requiresAdConsentForCountry("SG"), false);
      assert.equal(adsMod.requiresAdConsentForCountry("US", "true"), true);

      const pubAdsEu = adsMod.getPublicAdsConfig(adEnv, "FR");
      assert.ok(pubAdsEu && pubAdsEu.enabled === true);
      assert.equal(pubAdsEu.hasCookieProviders, true);
      assert.equal(pubAdsEu.requiresConsent, true);
      assert.deepEqual(pubAdsEu.aads, { bannerId: "2345678", rectId: "2345679" });
      assert.deepEqual(pubAdsEu.adsterra, { hasBanner: true, hasMobile: true, hasRect: true });
      assert.equal(pubAdsEu.renewGateSeconds, 6);
      assert.equal(pubAdsEu.exportGateSeconds, 4);
      // Raw Adsterra zone keys stay server-side (never leaked in /bff/session JSON)
      assert.equal(JSON.stringify(pubAdsEu).includes(adEnv.ADS_ADSTERRA_BANNER_KEY), false);

      const pubAdsUs = adsMod.getPublicAdsConfig(adEnv, "US");
      assert.ok(pubAdsUs && pubAdsUs.requiresConsent === false);

      // Invalid / unsafe hostnames fall back to default Adsterra host; non-HTTPS sponsor URLs rejected
      assert.equal(adsMod.sanitizeAdsterraHost("localhost"), "www.highperformanceformat.com");
      assert.equal(adsMod.sanitizeAdsterraHost("127.0.0.1"), "www.highperformanceformat.com");
      assert.equal(
        adsMod.sanitizeAdsterraHost("evil.com/path?x=1"),
        "www.highperformanceformat.com",
      );
      assert.equal(
        adsMod.getPublicAdsConfig({
          ADS_SPONSOR_URL: "javascript:alert(1)",
          ADS_SPONSOR_TITLE: "Bad",
        }),
        null,
      );

      // /bff/session includes `ads` when passed from worker.ts
      const sessWithAds = await bff.handleBffRequest(
        new Request("https://streamkeeper.loc.cc/bff/session"),
        BASE_ENV,
        ORIGIN,
        null,
        pubAdsEu,
      );
      assert.equal(sessWithAds.status, 200);
      const sessWithAdsBody = await sessWithAds.json();
      assert.deepEqual(sessWithAdsBody.ads, pubAdsEu);

      // /bff/ad-frame uses W3C-compatible CSP (no nonce overriding unsafe-inline), theme-synced color-scheme,
      // origin-only Referrer-Policy, SAMEORIGIN framing, and ignores query key spoofing
      const frameUrl = new URL(
        "https://streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=banner&theme=dark&key=deadbeefdeadbeef",
      );
      const frameRes = adsMod.handleAdFrameRequest(new Request(frameUrl), frameUrl, adEnv);
      assert.equal(frameRes.status, 200);
      assert.equal(frameRes.headers.get("x-frame-options"), "SAMEORIGIN");
      assert.equal(frameRes.headers.get("referrer-policy"), "origin");
      assert.equal(frameRes.headers.get("cache-control"), "no-store");
      const frameCsp = frameRes.headers.get("content-security-policy") ?? "";
      assert.match(frameCsp, /script-src 'unsafe-inline' 'unsafe-eval'/);
      assert.doesNotMatch(
        frameCsp,
        /'nonce-/,
        "ad-frame CSP must not mix nonce with unsafe-inline (W3C CSP ignores unsafe-inline when a nonce is present)",
      );
      assert.match(frameCsp, /frame-src https: blob: data: about:/);
      assert.match(frameCsp, /frame-ancestors 'self'/);
      assert.match(frameCsp, /object-src 'none'/);
      assert.match(frameCsp, /base-uri 'none'/);
      const frameHtml = await frameRes.text();
      assert.ok(frameHtml.includes('<meta name="color-scheme" content="dark">'));
      assert.ok(frameHtml.includes("color-scheme:dark;background:transparent"));
      assert.ok(frameHtml.includes("__skAdNotify"));
      assert.ok(frameHtml.includes("onerror="));
      assert.equal(frameHtml.includes('postMessage({type:"sk-ad-status",status:s},"*")'), false);
      assert.ok(frameHtml.includes(adEnv.ADS_ADSTERRA_BANNER_KEY));
      assert.ok(frameHtml.includes('data-cfasync="false"'));
      assert.equal(frameHtml.includes("deadbeefdeadbeef"), false);

      // Light theme query renders matching light color-scheme
      const lightUrl = new URL(
        "https://streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=banner&theme=light",
      );
      const lightHtml = await adsMod
        .handleAdFrameRequest(new Request(lightUrl), lightUrl, adEnv)
        .text();
      assert.ok(lightHtml.includes('<meta name="color-scheme" content="light">'));

      // Modern Adsterra path-prefix format + Native Banner support
      const modernPathEnv = {
        ADS_ENABLED: "true",
        ADS_FRAME_ORIGIN: "https://ads.streamkeeper.loc.cc",
        ADS_ADSTERRA_HOST: "bicea.org/22",
        ADS_ADSTERRA_BANNER_KEY: "z9y8x7w6v5u4t3s2r1q0p9o8n7",
        ADS_ADSTERRA_RECT_KEY: "https://altcdn.example.org/77/m1n2o3p4q5r6s7t8u9v0",
        ADS_ADSTERRA_NATIVE_URL: "https://pl999999.effectivegatecpm.com/abcdef1234567890/invoke.js",
      };
      const modernBannerUrl = new URL(
        "https://streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=banner",
      );
      const modernBannerRes = adsMod.handleAdFrameRequest(
        new Request(modernBannerUrl),
        modernBannerUrl,
        modernPathEnv,
      );
      assert.equal(modernBannerRes.status, 200);
      assert.match(
        modernBannerRes.headers.get("content-security-policy") ?? "",
        /https:\/\/bicea\.org/,
      );
      const modernBannerHtml = await modernBannerRes.text();
      assert.ok(modernBannerHtml.includes('src="https://bicea.org/22/z9y8x7w6v5u4t3s2r1q0p9o8n7"'));

      const modernRectUrl = new URL(
        "https://streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=rect",
      );
      const modernRectRes = adsMod.handleAdFrameRequest(
        new Request(modernRectUrl),
        modernRectUrl,
        modernPathEnv,
      );
      assert.equal(modernRectRes.status, 200);
      const modernRectHtml = await modernRectRes.text();
      assert.ok(
        modernRectHtml.includes('src="https://altcdn.example.org/77/m1n2o3p4q5r6s7t8u9v0"'),
      );
      assert.ok(modernRectHtml.includes('"key":"m1n2o3p4q5r6s7t8u9v0"'));

      // Native Banner renders auto-derived container div + async invoke script
      const nativeUrl = new URL(
        "https://ads.streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=native&theme=dark",
      );
      const nativeRes = adsMod.handleSafeFrameHostLockdown(
        new Request(nativeUrl),
        nativeUrl,
        modernPathEnv,
      );
      assert.ok(nativeRes && nativeRes.status === 200);
      // Cross-origin SafeFrame host omits X-Frame-Options, sets CORP cross-origin & explicit parent frame-ancestors
      assert.equal(nativeRes.headers.get("x-frame-options"), null);
      assert.equal(nativeRes.headers.get("cross-origin-resource-policy"), "cross-origin");
      assert.match(
        nativeRes.headers.get("content-security-policy") ?? "",
        /frame-ancestors 'self' https:\/\/streamkeeper\.loc\.cc/,
      );
      const nativeHtml = await nativeRes.text();
      assert.ok(nativeHtml.includes('<div id="container-abcdef1234567890"'));
      assert.ok(
        nativeHtml.includes(
          'src="https://pl999999.effectivegatecpm.com/abcdef1234567890/invoke.js"',
        ),
      );

      // SafeFrame host lockdown rejects every non-ad-frame route (/, /bff/session, /api/*) with 404
      for (const blockedPath of ["/", "/bff/session", "/api/v1/users/me", "/ads.txt"]) {
        const blockedUrl = new URL(`https://ads.streamkeeper.loc.cc${blockedPath}`);
        const lockedRes = adsMod.handleSafeFrameHostLockdown(
          new Request(blockedUrl),
          blockedUrl,
          modernPathEnv,
        );
        assert.ok(
          lockedRes && lockedRes.status === 404,
          `SafeFrame host must block ${blockedPath}`,
        );
      }
      // Primary app origin is unaffected by SafeFrame host lockdown
      assert.equal(
        adsMod.handleSafeFrameHostLockdown(
          new Request("https://streamkeeper.loc.cc/"),
          new URL("https://streamkeeper.loc.cc/"),
          modernPathEnv,
        ),
        null,
      );

      // Dynamic main-SPA CSP frame-src helper appends ONLY the single validated SafeFrame origin
      const sampleSpaCsp =
        "default-src 'self'; frame-src 'self' https://challenges.cloudflare.com; object-src 'none'";
      const updatedSpaCsp = adsMod.appendSafeFrameSrcToCsp(
        sampleSpaCsp,
        "https://ads.streamkeeper.loc.cc",
      );
      assert.equal(
        updatedSpaCsp,
        "default-src 'self'; frame-src 'self' https://challenges.cloudflare.com https://ads.streamkeeper.loc.cc; object-src 'none'",
      );
      assert.equal(
        adsMod.appendSafeFrameSrcToCsp(updatedSpaCsp, "https://ads.streamkeeper.loc.cc"),
        updatedSpaCsp,
        "appendSafeFrameSrcToCsp must be idempotent",
      );

      // Unsafe full script URLs & frame origins must be rejected
      assert.equal(adsMod.resolveAdsterraUnit("http://bicea.org/22/abcdef123456"), undefined);
      assert.equal(adsMod.resolveAdsterraUnit("https://localhost/22/abcdef123456"), undefined);
      assert.equal(adsMod.resolveAdsterraUnit("https://bicea.org/22/abcdef123456?x=1"), undefined);
      assert.equal(adsMod.sanitizePublicOrigin("http://ads.streamkeeper.loc.cc"), undefined);
      assert.equal(adsMod.sanitizePublicOrigin("https://ads.streamkeeper.loc.cc/path"), undefined);
      assert.equal(adsMod.sanitizePublicOrigin("https://127.0.0.1"), undefined);

      // Unknown provider/format rejected with 404
      const badFrameUrl = new URL(
        "https://streamkeeper.loc.cc/bff/ad-frame?provider=unknown&format=banner",
      );
      assert.equal(
        adsMod.handleAdFrameRequest(new Request(badFrameUrl), badFrameUrl, adEnv).status,
        404,
      );

      // Dynamic /ads.txt normalizes escaped newlines
      const adsTxtRes = adsMod.handleAdsTxtRequest(
        new Request("https://streamkeeper.loc.cc/ads.txt"),
        adEnv,
      );
      assert.ok(adsTxtRes);
      assert.equal(adsTxtRes.status, 200);
      assert.equal(
        await adsTxtRes.text(),
        "example.com, pub-123, DIRECT\nother.com, pub-456, RESELLER\n",
      );
      assert.equal(
        adsMod.handleAdsTxtRequest(new Request("https://streamkeeper.loc.cc/ads.txt"), {}),
        null,
      );

      // Client render waterfall (EU requiresConsent=true): unset/contextual NEVER selects Adsterra; "all" upgrades
      const parsedAdsEu = adsClientMod.parsePublicAdsConfig(pubAdsEu);
      assert.ok(parsedAdsEu && parsedAdsEu.requiresConsent === true);
      const unsetEuPlan = adsClientMod.resolveAdRenderPlan(
        "player_below",
        parsedAdsEu,
        "unset",
        false,
        "dark",
      );
      assert.equal(unsetEuPlan.kind, "iframe");
      assert.equal(unsetEuPlan.provider, "aads");
      assert.equal(unsetEuPlan.cookieBased, false);
      assert.equal(unsetEuPlan.src, "https://ad.a-ads.com/2345678?size=728x90");

      const ctxRectPlan = adsClientMod.resolveAdRenderPlan(
        "action_gate",
        parsedAdsEu,
        "contextual",
        false,
        "dark",
      );
      assert.equal(ctxRectPlan.kind, "iframe");
      assert.equal(ctxRectPlan.provider, "aads");
      assert.equal(ctxRectPlan.src, "https://ad.a-ads.com/2345679?size=300x250");

      const consentedDesktop = adsClientMod.resolveAdRenderPlan(
        "player_below",
        parsedAdsEu,
        "all",
        false,
        "dark",
      );
      assert.equal(consentedDesktop.kind, "iframe");
      assert.equal(consentedDesktop.provider, "adsterra");
      assert.equal(
        consentedDesktop.src,
        "/bff/ad-frame?provider=adsterra&format=banner&theme=dark",
      );
      assert.equal(consentedDesktop.width, 728);
      assert.equal(consentedDesktop.height, 90);

      // recordings_bottom stays "none" when no Native Banner is set (avoids duplicating 728x90 zone on /recordings)
      assert.deepEqual(
        adsClientMod.resolveAdRenderPlan("recordings_bottom", parsedAdsEu, "all", false, "dark"),
        { kind: "none" },
      );

      // Client render waterfall (non-EEA requiresConsent=false): unset loads Adsterra immediately; "contextual" opts out
      const parsedAdsUs = adsClientMod.parsePublicAdsConfig(pubAdsUs);
      assert.ok(parsedAdsUs && parsedAdsUs.requiresConsent === false);
      const unsetUsPlan = adsClientMod.resolveAdRenderPlan(
        "recordings_top",
        parsedAdsUs,
        "unset",
        false,
        "light",
      );
      assert.equal(unsetUsPlan.kind, "iframe");
      assert.equal(unsetUsPlan.provider, "adsterra");
      assert.equal(unsetUsPlan.src, "/bff/ad-frame?provider=adsterra&format=banner&theme=light");
      const optOutUsPlan = adsClientMod.resolveAdRenderPlan(
        "recordings_top",
        parsedAdsUs,
        "contextual",
        false,
        "dark",
      );
      assert.equal(optOutUsPlan.provider, "aads", "non-EEA CCPA opt-out must stop cookie ads");

      // SafeFrame + Native Banner client plan & strict cross-origin verifier
      const pubSafeNative = adsMod.getPublicAdsConfig(modernPathEnv, "US");
      const parsedSafeNative = adsClientMod.parsePublicAdsConfig(pubSafeNative);
      assert.ok(
        parsedSafeNative && parsedSafeNative.frameOrigin === "https://ads.streamkeeper.loc.cc",
      );
      assert.equal(parsedSafeNative.adsterra?.hasNative, true);

      const playerNativePlan = adsClientMod.resolveAdRenderPlan(
        "player_below",
        parsedSafeNative,
        "unset",
        false,
        "dark",
      );
      assert.equal(playerNativePlan.kind, "iframe");
      assert.equal(
        playerNativePlan.src,
        "https://ads.streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=native&theme=dark",
      );
      assert.equal(playerNativePlan.responsive, true);
      assert.equal(playerNativePlan.crossOriginSafeFrame, true);

      const recBottomNative = adsClientMod.resolveAdRenderPlan(
        "recordings_bottom",
        parsedSafeNative,
        "unset",
        false,
        "dark",
      );
      assert.equal(recBottomNative.kind, "iframe");
      assert.equal(recBottomNative.responsive, true);

      // Home mid-page & Discovery prefer high-eCPM Native Banner when configured
      for (const nativeSlot of ["home_mid", "discovery_bottom"]) {
        const slotPlan = adsClientMod.resolveAdRenderPlan(
          nativeSlot,
          parsedSafeNative,
          "unset",
          false,
          "dark",
        );
        assert.equal(slotPlan.kind, "iframe");
        assert.match(slotPlan.src, /format=native&theme=dark$/);
        assert.equal(slotPlan.responsive, true);
      }

      // Strict AdBlock postMessage origin & source verification
      const fakeWin = {};
      const otherWin = {};
      assert.equal(
        adsClientMod.isTrustedAdFrameMessage(
          { origin: "https://ads.streamkeeper.loc.cc", source: fakeWin },
          fakeWin,
          "https://ads.streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
          true,
        ),
        true,
      );
      assert.equal(
        adsClientMod.isTrustedAdFrameMessage(
          { origin: "https://ads.streamkeeper.loc.cc", source: otherWin },
          fakeWin,
          "https://ads.streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
          true,
        ),
        false,
        "must reject messages from a different iframe Window",
      );
      assert.equal(
        adsClientMod.isTrustedAdFrameMessage(
          { origin: "https://evil.example.com", source: fakeWin },
          fakeWin,
          "https://ads.streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
          true,
        ),
        false,
        "must reject spoofed origins in SafeFrame mode",
      );
      assert.equal(
        adsClientMod.isTrustedAdFrameMessage(
          { origin: "null", source: fakeWin },
          fakeWin,
          "https://ads.streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
          true,
        ),
        false,
        "SafeFrame mode must reject opaque null origin",
      );
      assert.equal(
        adsClientMod.isTrustedAdFrameMessage(
          { origin: "null", source: fakeWin },
          fakeWin,
          undefined,
          "https://streamkeeper.loc.cc",
          false,
        ),
        true,
        "same-origin opaque sandbox accepts pinned iframe window messages",
      );

      // Strict SafeFrame cross-origin verification (prevents sandbox escape on same-origin or spoofed hosts)
      assert.equal(
        adsClientMod.isVerifiedCrossOriginSafeFrame(
          "https://ads.streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=banner",
          "https://ads.streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
        ),
        true,
      );
      assert.equal(
        adsClientMod.isVerifiedCrossOriginSafeFrame(
          "/bff/ad-frame?provider=adsterra&format=banner",
          "https://ads.streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
        ),
        false,
        "relative same-origin frame must NEVER pass cross-origin SafeFrame check",
      );
      assert.equal(
        adsClientMod.isVerifiedCrossOriginSafeFrame(
          "https://streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=banner",
          "https://streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
        ),
        false,
        "same-origin frameOrigin must NEVER pass cross-origin SafeFrame check",
      );
      assert.equal(
        adsClientMod.isVerifiedCrossOriginSafeFrame(
          "https://ads.streamkeeper.loc.cc.evil.com/bff/ad-frame",
          "https://ads.streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
        ),
        false,
        "prefix-spoofed hostname must NEVER pass SafeFrame check",
      );
      assert.equal(
        adsClientMod.isVerifiedCrossOriginSafeFrame(
          "http://ads.streamkeeper.loc.cc/bff/ad-frame",
          "https://ads.streamkeeper.loc.cc",
          "https://streamkeeper.loc.cc",
        ),
        false,
        "HTTP downgrade must NEVER pass SafeFrame check",
      );

      const consentedMobile = adsClientMod.resolveAdRenderPlan(
        "targets_bottom",
        parsedAdsEu,
        "all",
        true,
        "dark",
      );
      assert.equal(consentedMobile.kind, "iframe");
      assert.equal(consentedMobile.provider, "adsterra");
      assert.equal(consentedMobile.src, "/bff/ad-frame?provider=adsterra&format=mobile&theme=dark");

      const consentedGate = adsClientMod.resolveAdRenderPlan(
        "action_gate",
        parsedAdsEu,
        "all",
        false,
        "dark",
      );
      assert.equal(consentedGate.kind, "iframe");
      assert.equal(consentedGate.provider, "adsterra");
      assert.equal(consentedGate.src, "/bff/ad-frame?provider=adsterra&format=rect&theme=dark");
      assert.equal(consentedGate.width, 300);
      assert.equal(consentedGate.height, 250);

      // Sponsor-only fallback works cookie-free when no third-party network is configured
      const sponsorOnly = adsClientMod.parsePublicAdsConfig({
        enabled: true,
        hasCookieProviders: false,
        sponsor: pubAdsEu.sponsor,
        renewGateSeconds: 5,
        exportGateSeconds: 5,
      });
      const sponsorPlan = adsClientMod.resolveAdRenderPlan(
        "player_below",
        sponsorOnly,
        "unset",
        false,
        "dark",
      );
      assert.equal(sponsorPlan.kind, "sponsor");
      assert.equal(sponsorPlan.sponsor.url, "https://partner.example.com/?ref=sk");
    }

    // 17) Admin Ad Revenue Proxy (/bff/admin/ad-revenue): strict admin auth, Adsterra API aggregation & cache
    {
      const adsRevMod = await import(pathToFileURL(adsRevenueProbeFile).href);
      adsRevMod.resetAdRevenueCache();

      const revAdminEnv = {
        ...BASE_ENV,
        ADS_ENABLED: "true",
        ADS_FRAME_ORIGIN: "https://ads.streamkeeper.loc.cc",
        ADS_ADSTERRA_HOST: "bicea.org/22",
        ADS_ADSTERRA_BANNER_KEY: "a1b2c3d4e5f6a7b8c9d0e1f2",
        ADS_ADSTERRA_MOBILE_KEY: "b2c3d4e5f6a7b8c9d0e1f2a1",
        ADS_ADSTERRA_RECT_KEY: "c3d4e5f6a7b8c9d0e1f2a1b2",
        ADS_ADSTERRA_NATIVE_URL: "https://pl999999.effectivegatecpm.com/abcdef1234567890/invoke.js",
        ADS_SPONSOR_URL: "https://klap.app/?via=nguyen-phuc",
        ADS_SPONSOR_TITLE: "Turn recorded livestreams into viral shorts with AI",
        ADS_SPONSOR_BADGE: "30% OFF · Partner",
        ADS_SPONSOR_CTA: "Try Klap free",
      };
      const revUrl = new URL("https://streamkeeper.loc.cc/bff/admin/ad-revenue?days=7");

      // Unauthenticated -> 401
      const unauthRes = await adsRevMod.handleAdminAdRevenueRequest(
        new Request(revUrl),
        revUrl,
        revAdminEnv,
        ORIGIN,
      );
      assert.equal(unauthRes.status, 401);

      // Authenticated non-admin -> 403
      globalThis.fetch = async (input) => {
        if (String(input).endsWith("/api/v1/users/me")) {
          return new Response(
            JSON.stringify({ id: "u1", email: "user@example.com", is_admin: false }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        throw new Error(`unexpected fetch: ${input}`);
      };
      const regularCookie = await bff.sealJson(
        { mode: "api_key", token: "sk_regular", exp: Math.floor(Date.now() / 1000) + 3600 },
        SECRET,
      );
      const nonAdminRes = await adsRevMod.handleAdminAdRevenueRequest(
        new Request(revUrl, { headers: { Cookie: `__Host-sk_session=${regularCookie}` } }),
        revUrl,
        revAdminEnv,
        ORIGIN,
      );
      assert.equal(nonAdminRes.status, 403);

      // Authenticated admin WITHOUT token -> 200 setup state + live stackHealth
      globalThis.fetch = async (input) => {
        if (String(input).endsWith("/api/v1/users/me")) {
          return new Response(
            JSON.stringify({ id: "a1", email: "admin@example.com", is_admin: true }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
        throw new Error(`unexpected fetch: ${input}`);
      };
      const adminCookie = await bff.sealJson(
        { mode: "api_key", token: "sk_admin", exp: Math.floor(Date.now() / 1000) + 3600 },
        SECRET,
      );
      const unconfiguredRes = await adsRevMod.handleAdminAdRevenueRequest(
        new Request(revUrl, { headers: { Cookie: `__Host-sk_session=${adminCookie}` } }),
        revUrl,
        revAdminEnv,
        ORIGIN,
      );
      assert.equal(unconfiguredRes.status, 200);
      const unconfiguredBody = await unconfiguredRes.json();
      assert.equal(unconfiguredBody.adsterraConnected, false);
      assert.equal(unconfiguredBody.stackHealth.safeFrameOrigin, "https://ads.streamkeeper.loc.cc");
      assert.equal(unconfiguredBody.stackHealth.units.native, true);
      assert.equal(unconfiguredBody.stackHealth.sponsor.host, "klap.app");

      // Authenticated admin WITH ADS_ADSTERRA_API_TOKEN -> aggregates stats + caches 3m + never leaks token
      const SECRET_ADSTERRA_TOKEN = "adsterra_super_secret_token_999";
      const todayUtc = new Date().toISOString().slice(0, 10);
      let adsterraCalls = 0;
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.endsWith("/api/v1/users/me")) {
          return new Response(JSON.stringify({ id: "a1", is_admin: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        adsterraCalls += 1;
        const hdrs = new Headers(init?.headers);
        assert.equal(hdrs.get("x-api-key"), SECRET_ADSTERRA_TOKEN);
        if (u.includes("/domains.json")) {
          return new Response(
            JSON.stringify({ items: [{ id: 6274101, title: "ads.streamkeeper.loc.cc" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("/placements.json")) {
          return new Response(
            JSON.stringify({
              items: [
                { id: 101, domain_id: 6274101, title: "NativeBanner_1" },
                { id: 102, domain_id: 6274101, title: "Banner 728x90" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("group_by=date")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  date: todayUtc,
                  impression: 2500,
                  clicks: 35,
                  ctr: "1.40",
                  cpm: "2.50",
                  revenue: "6.25",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("group_by=placement")) {
          return new Response(
            JSON.stringify({
              items: [
                { placement: 102, impression: 1000, clicks: 5, revenue: "1.25" },
                { placement: 101, impression: 1500, clicks: 30, revenue: "5.00" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u.includes("group_by=country")) {
          return new Response(
            JSON.stringify({
              items: [
                { country: "GB", impression: 800, clicks: 10, revenue: "1.75" },
                { country: "US", impression: 1700, clicks: 25, revenue: "4.50" },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        throw new Error(`unexpected adsterra fetch: ${u}`);
      };

      const connectedEnv = {
        ...revAdminEnv,
        ADS_ADSTERRA_API_TOKEN: SECRET_ADSTERRA_TOKEN,
      };
      const liveRes = await adsRevMod.handleAdminAdRevenueRequest(
        new Request(revUrl, { headers: { Cookie: `__Host-sk_session=${adminCookie}` } }),
        revUrl,
        connectedEnv,
        ORIGIN,
      );
      assert.equal(liveRes.status, 200);
      const liveText = await liveRes.text();
      assert.equal(liveText.includes(SECRET_ADSTERRA_TOKEN), false, "API token must never leak");
      const liveBody = JSON.parse(liveText);
      assert.equal(liveBody.adsterraConnected, true);
      assert.equal(liveBody.cached, false);
      assert.equal(liveBody.summary.totalRevenue, 6.25);
      assert.equal(liveBody.summary.totalImpressions, 2500);
      assert.equal(liveBody.summary.payoutProgressPct, 25);
      assert.equal(liveBody.byPlacement[0].title, "NativeBanner_1");
      assert.equal(liveBody.byPlacement[0].revenue, 5);
      assert.equal(liveBody.byCountry[0].country, "US");
      assert.equal(adsterraCalls, 5);

      // Second request within cache window serves cached stats without hitting Adsterra again
      const cachedRes = await adsRevMod.handleAdminAdRevenueRequest(
        new Request(revUrl, { headers: { Cookie: `__Host-sk_session=${adminCookie}` } }),
        revUrl,
        connectedEnv,
        ORIGIN,
      );
      const cachedBody = await cachedRes.json();
      assert.equal(cachedBody.cached, true);
      assert.equal(adsterraCalls, 5);

      // Explicit refresh=1 bypasses cache
      const refreshUrl = new URL(
        "https://streamkeeper.loc.cc/bff/admin/ad-revenue?days=7&refresh=1",
      );
      const refreshedRes = await adsRevMod.handleAdminAdRevenueRequest(
        new Request(refreshUrl, { headers: { Cookie: `__Host-sk_session=${adminCookie}` } }),
        refreshUrl,
        connectedEnv,
        ORIGIN,
      );
      const refreshedBody = await refreshedRes.json();
      assert.equal(refreshedBody.cached, false);
      assert.equal(adsterraCalls, 10);
      adsRevMod.resetAdRevenueCache();
    }

    // 18) International Edge SEO: 301 canonical redirects, dynamic sitemap/robots, IndexNow,
    //     CSP-hashed JSON-LD (WebApplication + Organization + FAQPage), RTL & noindex guards
    {
      const seoMod = await import(pathToFileURL(seoWorkerProbeFile).href);
      const seoWorkerSrc = fs
        .readFileSync(path.resolve(root, "worker.ts"), "utf8")
        .replace("./worker-ads-revenue", "./__worker_ads_revenue_probe.mjs")
        .replace("./worker-ads", "./__worker_ads_probe.mjs")
        .replace("./worker-vast", "./__worker_vast_probe.mjs")
        .replace("./worker-bff", "./__worker_bff_probe.mjs")
        .replace("./worker-billing-queue", "./__worker_billing_queue_probe.mjs")
        .replace("./worker-geo", "./__worker_geo_probe.mjs")
        .replace("./worker-r2", "./__worker_r2_probe.mjs")
        .replace("./worker-seo", "./__worker_seo_probe.mjs")
        .replace("./worker-uptime", "./__worker_uptime_probe.mjs");
      const seoWorkerJs = ts.transpileModule(seoWorkerSrc, {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const seoMainFile = path.resolve(probeDir, "__worker_seo_main_probe.mjs");
      fs.writeFileSync(seoMainFile, seoWorkerJs);
      try {
        const w = await import(pathToFileURL(seoMainFile).href);
        const realIndexHtml = fs.readFileSync(path.resolve(root, "index.html"), "utf8");
        const bootScriptMatch = realIndexHtml.match(/<script>([\s\S]*?)<\/script>/);
        assert.ok(bootScriptMatch, "index.html must have boot script");
        const bootHash = crypto.createHash("sha256").update(bootScriptMatch[1]).digest("base64");
        const baseCsp = `default-src 'self'; script-src 'self' 'sha256-${bootHash}'; frame-src 'self'`;
        const INDEXNOW_KEY = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
        const GSC_TOKEN = "google-verify-token-2026-abc";
        const seoEnv = {
          ASSETS: {
            async fetch() {
              return new Response(realIndexHtml, {
                status: 200,
                headers: {
                  "Content-Type": "text/html; charset=utf-8",
                  "Content-Security-Policy": baseCsp,
                },
              });
            },
          },
          ORIGIN_URL: "https://origin.internal.test",
          BFF_COOKIE_SECRET: "super-secret-32-byte-key-for-edge-bff-tests!",
          BLOCKED_COUNTRIES: "VN",
          ADS_FRAME_ORIGIN: "https://ads.streamkeeper.loc.cc",
          SEO_INDEXNOW_KEY: INDEXNOW_KEY,
          SEO_GOOGLE_VERIFICATION: GSC_TOKEN,
        };

        // (a) Canonical 301 redirects
        for (const [from, to] of [
          ["https://streamkeeper.loc.cc/en", "https://streamkeeper.loc.cc/"],
          ["https://streamkeeper.loc.cc/JA/", "https://streamkeeper.loc.cc/ja"],
          ["https://streamkeeper.loc.cc/zh-CN/", "https://streamkeeper.loc.cc/zh-cn"],
        ]) {
          const redir = await w.default.fetch(
            new Request(from, { headers: { "CF-IPCountry": "US" } }),
            seoEnv,
          );
          assert.equal(redir.status, 301, `${from} must 301 redirect`);
          assert.equal(redir.headers.get("location"), to);
        }

        // (b) Dynamic origin-aware /sitemap.xml with 11 locales + x-default
        const sitemapRes = await w.default.fetch(
          new Request("https://custom-seo.example.com/sitemap.xml", {
            headers: { "CF-IPCountry": "US" },
          }),
          seoEnv,
        );
        assert.equal(sitemapRes.status, 200);
        const sitemapXml = await sitemapRes.text();
        assert.match(sitemapXml, /<loc>https:\/\/custom-seo\.example\.com\/<\/loc>/);
        assert.match(sitemapXml, /<loc>https:\/\/custom-seo\.example\.com\/ja<\/loc>/);
        assert.match(sitemapXml, /hreflang="zh-Hans"/);
        assert.match(sitemapXml, /hreflang="x-default"/);
        assert.equal(sitemapXml.includes("/pricing"), false);
        assert.equal(sitemapXml.includes("/revenue"), false);
        assert.equal(sitemapXml.includes("/dashboard"), false);

        // (c) Dynamic /robots.txt references exact host sitemap + disallows private/revenue/pricing
        const robotsRes = await w.default.fetch(
          new Request("https://custom-seo.example.com/robots.txt", {
            headers: { "CF-IPCountry": "US" },
          }),
          seoEnv,
        );
        assert.equal(robotsRes.status, 200);
        const robotsTxt = await robotsRes.text();
        assert.match(robotsTxt, /Sitemap: https:\/\/custom-seo\.example\.com\/sitemap\.xml/);
        assert.match(robotsTxt, /Disallow: \/revenue/);
        assert.match(robotsTxt, /Disallow: \/pricing/);

        // (d) IndexNow verification key file
        const keyRes = await w.default.fetch(
          new Request(`https://streamkeeper.loc.cc/${INDEXNOW_KEY}.txt`, {
            headers: { "CF-IPCountry": "US" },
          }),
          seoEnv,
        );
        assert.equal(keyRes.status, 200);
        assert.equal(await keyRes.text(), INDEXNOW_KEY);

        // (e) Edge HTML enhancement for /ja and /ar (RTL) + exact CSP SHA-256 parity
        const jaRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/ja", {
            headers: { "CF-IPCountry": "JP", Accept: "text/html" },
          }),
          seoEnv,
        );
        assert.equal(jaRes.status, 200);
        assert.equal(jaRes.headers.get("content-language"), "ja");
        assert.equal(jaRes.headers.get("x-robots-tag"), null);
        const jaHtml = await jaRes.text();
        assert.match(jaHtml, /<html lang="ja" dir="ltr">/);
        assert.match(
          jaHtml,
          /<link rel="canonical" href="https:\/\/streamkeeper\.loc\.cc\/ja" \/>/,
        );
        assert.match(jaHtml, /hreflang="x-default" href="https:\/\/streamkeeper\.loc\.cc\/"/);
        assert.match(
          jaHtml,
          /property="og:image" content="https:\/\/streamkeeper\.loc\.cc\/og-card\.png"/,
        );
        assert.match(jaHtml, new RegExp(`google-site-verification" content="${GSC_TOKEN}"`));
        assert.match(jaHtml, /<noscript><main lang="ja" dir="ltr"/);
        // Boot script remains untouched
        assert.ok(
          jaHtml.includes(bootScriptMatch[0]),
          "boot script must remain byte-for-byte identical",
        );
        // JSON-LD parses cleanly and its SHA-256 hash is appended to CSP script-src
        const jsonLdMatch = jaHtml.match(
          /<script type="application\/ld\+json">([\s\S]*?)<\/script>/,
        );
        assert.ok(jsonLdMatch, "JSON-LD script must be injected on /ja");
        const parsedLd = JSON.parse(jsonLdMatch[1]);
        assert.equal(parsedLd["@graph"].length, 4);
        assert.equal(parsedLd["@graph"][2]["@type"], "FAQPage");
        assert.equal(parsedLd["@graph"][2].mainEntity.length, 6);
        assert.equal(parsedLd["@graph"][3]["@type"], "VideoObject");
        assert.equal(
          parsedLd["@graph"][3].embedUrl,
          "https://www.youtube-nocookie.com/embed/R9-i7zc4Gxc",
        );
        assert.equal(parsedLd["@graph"][3].contentUrl, "https://youtu.be/R9-i7zc4Gxc");
        assert.equal(parsedLd["@graph"][3].duration, "PT41S");
        assert.equal(parsedLd["@graph"][3].inLanguage, "ja");
        const expectedLdHash = crypto.createHash("sha256").update(jsonLdMatch[1]).digest("base64");
        const jaCsp = jaRes.headers.get("content-security-policy") || "";
        assert.ok(jaCsp.includes(`'sha256-${bootHash}'`), "CSP must retain boot script hash");
        assert.ok(jaCsp.includes(`'sha256-${expectedLdHash}'`), "CSP must whitelist JSON-LD hash");
        assert.ok(
          jaCsp.includes("https://ads.streamkeeper.loc.cc"),
          "CSP must still include SafeFrame frame-src",
        );

        const arRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/ar", {
            headers: { "CF-IPCountry": "AE", Accept: "text/html" },
          }),
          seoEnv,
        );
        assert.equal(arRes.status, 200);
        const arHtml = await arRes.text();
        assert.match(arHtml, /<html lang="ar" dir="rtl">/);

        // (f) Private/unknown HTML paths receive X-Robots-Tag: noindex, nofollow
        const privRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/dashboard", {
            headers: { "CF-IPCountry": "US", Accept: "text/html" },
          }),
          seoEnv,
        );
        assert.equal(privRes.status, 200);
        assert.equal(privRes.headers.get("x-robots-tag"), "noindex, nofollow");

        // (g) POST /bff/admin/seo/indexnow enforces method, auth, CSRF, Admin role & submits 13 URLs
        const getMethodRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/bff/admin/seo/indexnow", {
            method: "GET",
            headers: { "CF-IPCountry": "US" },
          }),
          seoEnv,
        );
        assert.equal(getMethodRes.status, 405);

        const unauthRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/bff/admin/seo/indexnow", {
            method: "POST",
            headers: { "CF-IPCountry": "US" },
          }),
          seoEnv,
        );
        assert.equal(unauthRes.status, 401);

        const adminCookie = await bff.sealJson(
          {
            mode: "google",
            token: "admin-seo-token",
            email: "admin@example.com",
            exp: Math.floor(Date.now() / 1000) + 3600,
          },
          seoEnv.BFF_COOKIE_SECRET,
          "bff-session",
        );

        // Missing CSRF header -> 403
        const noCsrfRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/bff/admin/seo/indexnow", {
            method: "POST",
            headers: {
              "CF-IPCountry": "US",
              Cookie: `__Host-sk_session=${adminCookie}`,
            },
          }),
          seoEnv,
        );
        assert.equal(noCsrfRes.status, 403);

        // Authorized Admin + CSRF -> submits all 13 public URLs to api.indexnow.org
        let submittedPayload = null;
        globalThis.fetch = async (input, init) => {
          const u =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (u.includes("/api/v1/users/me")) {
            return new Response(JSON.stringify({ id: "u1", is_admin: true }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (u === "https://api.indexnow.org/indexnow") {
            submittedPayload = JSON.parse(String(init?.body || "{}"));
            return new Response("", { status: 200 });
          }
          throw new Error(`unexpected seo fetch: ${u}`);
        };
        const pingRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/bff/admin/seo/indexnow", {
            method: "POST",
            headers: {
              "CF-IPCountry": "US",
              Origin: "https://streamkeeper.loc.cc",
              "X-Requested-With": "StreamKeeper",
              Cookie: `__Host-sk_session=${adminCookie}`,
            },
          }),
          seoEnv,
        );
        assert.equal(pingRes.status, 200);
        const pingBody = await pingRes.json();
        assert.equal(pingBody.ok, true);
        assert.equal(pingBody.submittedCount, 13);
        assert.equal(submittedPayload?.key, INDEXNOW_KEY);
        assert.equal(submittedPayload?.urlList?.length, 13);
        assert.equal(seoMod.listPublicSeoUrls("https://streamkeeper.loc.cc").length, 13);

        // (f) Cross-origin SafeFrame geo-bypass token: allows geo-bypassed VN operator sessions
        //     to render ads.streamkeeper.loc.cc/bff/ad-frame without HTTP 451 / X-Frame-Options: DENY,
        //     while keeping unauthenticated VN direct hits and non-ad-frame paths strictly blocked.
        const geoAdsEnv = {
          ...seoEnv,
          GEO_BYPASS_SECRET: "operator-geo-unlock-secret-at-least-24chars",
          ADS_ENABLED: "true",
          ADS_ADSTERRA_NATIVE_URL:
            "https://pl999999.effectivegatecpm.com/abcdef1234567890/invoke.js",
        };
        const unlockRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/bff/geo-unlock", {
            method: "POST",
            headers: { "CF-IPCountry": "VN", "Content-Type": "application/json" },
            body: JSON.stringify({ key: geoAdsEnv.GEO_BYPASS_SECRET }),
          }),
          geoAdsEnv,
        );
        assert.equal(unlockRes.status, 200);
        const geoCookie = (unlockRes.headers.get("set-cookie") || "").split(";")[0];
        assert.match(geoCookie, /^__Host-sk_geo_bypass=/);

        // Direct VN request to SafeFrame WITHOUT token -> still 451 + X-Frame-Options: DENY
        const blockedAdFrame = await w.default.fetch(
          new Request(
            "https://ads.streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=native&theme=dark",
            { headers: { "CF-IPCountry": "VN" } },
          ),
          geoAdsEnv,
        );
        assert.equal(blockedAdFrame.status, 451);

        // Geo-bypassed /bff/session receives a signed short-lived frameBypassToken
        const vnSessionRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/bff/session", {
            headers: { "CF-IPCountry": "VN", Cookie: geoCookie },
          }),
          geoAdsEnv,
        );
        assert.equal(vnSessionRes.status, 200);
        const vnSession = await vnSessionRes.json();
        const gbToken = vnSession?.ads?.frameBypassToken;
        assert.match(String(gbToken || ""), /^\d{9,12}\.[a-f0-9]{64}$/);

        // Client resolveAdRenderPlan appends &gb=<token> to SafeFrame src
        const adsClientForGeo = await import(pathToFileURL(adsClientProbeFile).href);
        const parsedVnAds = adsClientForGeo.parsePublicAdsConfig(vnSession.ads);
        const vnPlan = adsClientForGeo.resolveAdRenderPlan(
          "home_mid",
          parsedVnAds,
          "all",
          false,
          "dark",
        );
        assert.equal(vnPlan.kind, "iframe");
        assert.ok(vnPlan.src.includes(`&gb=${gbToken}`));

        // SafeFrame request with valid ?gb= from VN -> 200, NO X-Frame-Options: DENY, emits frame_ready
        const allowedAdFrame = await w.default.fetch(
          new Request(vnPlan.src, { headers: { "CF-IPCountry": "VN" } }),
          geoAdsEnv,
        );
        assert.equal(allowedAdFrame.status, 200);
        assert.equal(allowedAdFrame.headers.get("x-frame-options"), null);
        const allowedAdHtml = await allowedAdFrame.text();
        assert.ok(allowedAdHtml.includes('window.__skAdNotify("frame_ready")'));

        // Tampered token -> 451; valid token on non-ad-frame path -> still 451
        const tamperedRes = await w.default.fetch(
          new Request(
            `https://ads.streamkeeper.loc.cc/bff/ad-frame?provider=adsterra&format=native&theme=dark&gb=${gbToken}0`,
            { headers: { "CF-IPCountry": "VN" } },
          ),
          geoAdsEnv,
        );
        assert.equal(tamperedRes.status, 451);

        const nonAdPathRes = await w.default.fetch(
          new Request(`https://streamkeeper.loc.cc/bff/session?gb=${gbToken}`, {
            headers: { "CF-IPCountry": "VN" },
          }),
          geoAdsEnv,
        );
        assert.equal(nonAdPathRes.status, 451);

        // (g) Google OAuth silent refresh hardening:
        //     - Uses embedded JWT `exp` claim & refreshes proactively within 300s
        //     - Transient 5xx from Google token endpoint returns 503 & preserves refresh_token cookie
        //     - Definitive 400 invalid_grant clears the cookie (max-age=0)
        //     - Upstream 401 (without X-SK-Clear-Session: 1) triggers 1 transparent forced refresh + GET retry
        const authTestEnv = {
          ...seoEnv,
          GOOGLE_CLIENT_ID: "test-google-client.apps.googleusercontent.com",
          GOOGLE_CLIENT_SECRET: "test-google-secret",
        };
        const nowUnix = Math.floor(Date.now() / 1000);
        const staleJwt = makeFakeJwt({
          iss: "https://accounts.google.com",
          sub: "u-refresh-test",
          email: "user@example.com",
          exp: nowUnix - 10,
        });
        const freshJwt = makeFakeJwt({
          iss: "https://accounts.google.com",
          sub: "u-refresh-test",
          email: "user@example.com",
          exp: nowUnix + 3600,
        });
        const expiredCookieVal = await bff.sealJson(
          {
            mode: "google",
            token: staleJwt,
            idToken: staleJwt,
            refreshToken: "1//valid_rt_keep",
            email: "user@example.com",
            exp: nowUnix + 600, // Wall-clock higher, but JWT exp is already past!
          },
          SECRET,
        );

        // 1) Transient Google 503 MUST NOT clear the user's cookie
        globalThis.fetch = async (url) => {
          if (String(url) === "https://oauth2.googleapis.com/token") {
            return new Response("upstream down", { status: 503 });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        };
        const transientRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/api/v1/recordings", {
            headers: { "CF-IPCountry": "US", Cookie: `__Host-sk_session=${expiredCookieVal}` },
          }),
          authTestEnv,
        );
        assert.equal(transientRes.status, 503);
        assert.equal(getSetCookies(transientRes).length, 0);

        // 2) Definitive 400 invalid_grant clears the cookie cleanly
        globalThis.fetch = async (url) => {
          if (String(url) === "https://oauth2.googleapis.com/token") {
            return new Response(JSON.stringify({ error: "invalid_grant" }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (String(url).includes("/api/v1/recordings")) {
            return new Response(JSON.stringify({ detail: "Unauthorized" }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            });
          }
          throw new Error(`Unexpected fetch: ${url}`);
        };
        const revokedRtRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/api/v1/recordings", {
            headers: { "CF-IPCountry": "US", Cookie: `__Host-sk_session=${expiredCookieVal}` },
          }),
          authTestEnv,
        );
        assert.equal(revokedRtRes.status, 401);
        assert.ok(getSetCookies(revokedRtRes).some((c) => /max-age=0/i.test(c)));

        // 3) Upstream 401 (clock skew / rejected token) on a "fresh" cookie triggers ONE forced
        //    Google refresh + transparent GET retry -> 200 OK with updated Set-Cookie!
        const seeminglyFreshJwt = makeFakeJwt({
          iss: "https://accounts.google.com",
          sub: "u-refresh-test",
          email: "user@example.com",
          exp: nowUnix + 1800,
        });
        const seeminglyFreshCookie = await bff.sealJson(
          {
            mode: "google",
            token: seeminglyFreshJwt,
            idToken: seeminglyFreshJwt,
            refreshToken: "1//valid_rt_retry",
            email: "user@example.com",
            exp: nowUnix + 1800,
          },
          SECRET,
        );
        let upstreamAttempts = 0;
        let googleForcedRefreshes = 0;
        globalThis.fetch = async (url, init) => {
          const targetStr = String(url);
          if (targetStr === "https://oauth2.googleapis.com/token") {
            googleForcedRefreshes += 1;
            return new Response(JSON.stringify({ id_token: freshJwt, expires_in: 3600 }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (targetStr.includes("/api/v1/recordings")) {
            upstreamAttempts += 1;
            const auth = new Headers(init?.headers).get("authorization");
            if (upstreamAttempts === 1) {
              assert.equal(auth, `Bearer ${seeminglyFreshJwt}`);
              return new Response(JSON.stringify({ detail: "Google token has expired" }), {
                status: 401,
                headers: { "Content-Type": "application/json" },
              });
            }
            assert.equal(auth, `Bearer ${freshJwt}`);
            return new Response(JSON.stringify([{ id: "rec-ok" }]), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          throw new Error(`Unexpected fetch: ${targetStr}`);
        };
        const healedRes = await w.default.fetch(
          new Request("https://streamkeeper.loc.cc/api/v1/recordings?q=huong_linh97", {
            headers: { "CF-IPCountry": "US", Cookie: `__Host-sk_session=${seeminglyFreshCookie}` },
          }),
          authTestEnv,
        );
        assert.equal(healedRes.status, 200);
        assert.equal(upstreamAttempts, 2);
        assert.equal(googleForcedRefreshes, 1);
        assert.ok(getSetCookies(healedRes).some((c) => c.startsWith("__Host-sk_session=")));
        const healedJson = await healedRes.json();
        assert.equal(healedJson[0]?.id, "rec-ok");

        // 19) In-Stream Video Ads (YouTube-style Hybrid VAST + Overlay, SSRF/VPAID guards, CSP)
        const vastMod = await import(pathToFileURL(vastProbeFile).href);
        const adsModForVast = await import(pathToFileURL(adsProbeFile).href);
        const adsClientForVast = await import(pathToFileURL(adsClientProbeFile).href);

        // Duration & skip offset parsers
        assert.equal(vastMod.parseVastDurationSeconds("00:00:15"), 15);
        assert.equal(vastMod.parseVastDurationSeconds("00:01:30.5"), 90.5);
        assert.equal(vastMod.parseVastDurationSeconds("invalid"), null);
        assert.equal(vastMod.parseVastSkipOffsetSeconds("00:00:05", 30), 5);
        assert.equal(vastMod.parseVastSkipOffsetSeconds("25%", 20), 5);

        // Multi-hop Wrapper -> InLine resolution merges impressions + rejects VPAID + chooses MP4
        const wrapperXml = `<?xml version="1.0" encoding="UTF-8"?>
<VAST version="4.2">
  <Ad id="wrap1">
    <Wrapper>
      <Impression><![CDATA[https://track.adnet.example/imp-wrapper]]></Impression>
      <VASTAdTagURI><![CDATA[https://vast.adnet.example/inline.xml]]></VASTAdTagURI>
      <Creatives><Creative><Linear><TrackingEvents>
        <Tracking event="start"><![CDATA[https://track.adnet.example/start-wrapper]]></Tracking>
      </TrackingEvents></Linear></Creative></Creatives>
    </Wrapper>
  </Ad>
</VAST>`;
        const inlineXml = `<?xml version="1.0" encoding="UTF-8"?>
<VAST version="4.2">
  <Ad id="inl1">
    <InLine>
      <AdTitle><![CDATA[Cloud Hosting Promo]]></AdTitle>
      <Impression><![CDATA[https://track.adnet.example/imp-inline]]></Impression>
      <Impression><![CDATA[http://insecure.example/ignored]]></Impression>
      <Creatives><Creative><Linear skipoffset="00:00:05">
        <Duration>00:00:15</Duration>
        <TrackingEvents>
          <Tracking event="start"><![CDATA[https://track.adnet.example/start-inline]]></Tracking>
          <Tracking event="firstQuartile"><![CDATA[https://track.adnet.example/q1]]></Tracking>
          <Tracking event="midpoint"><![CDATA[https://track.adnet.example/mid]]></Tracking>
          <Tracking event="thirdQuartile"><![CDATA[https://track.adnet.example/q3]]></Tracking>
          <Tracking event="complete"><![CDATA[https://track.adnet.example/done]]></Tracking>
          <Tracking event="skip"><![CDATA[https://track.adnet.example/skip]]></Tracking>
        </TrackingEvents>
        <VideoClicks>
          <ClickThrough><![CDATA[https://sponsor.example.com/offer?src=sk]]></ClickThrough>
          <ClickTracking><![CDATA[https://track.adnet.example/click]]></ClickTracking>
        </VideoClicks>
        <MediaFiles>
          <MediaFile delivery="progressive" type="application/javascript" apiFramework="VPAID"><![CDATA[https://evil.example/vpaid.js]]></MediaFile>
          <MediaFile delivery="progressive" type="video/mp4" apiFramework="VPAID"><![CDATA[https://evil.example/vpaid.mp4]]></MediaFile>
          <MediaFile delivery="streaming" type="video/mp4"><![CDATA[https://cdn.adnet.example/hls.m3u8]]></MediaFile>
          <MediaFile delivery="progressive" type="video/webm" width="640" height="360" bitrate="700"><![CDATA[https://cdn.adnet.example/ad.webm]]></MediaFile>
          <MediaFile delivery="progressive" type="video/mp4" width="1280" height="720" bitrate="1400"><![CDATA[https://cdn.adnet.example/ad-720p.mp4]]></MediaFile>
        </MediaFiles>
      </Linear></Creative></Creatives>
    </InLine>
  </Ad>
</VAST>`;

        const mockVastFetch = async (u) => {
          const s = String(u);
          if (s === "https://vast.adnet.example/wrapper.xml") {
            return new Response(wrapperXml, {
              status: 200,
              headers: { "Content-Type": "application/xml" },
            });
          }
          if (s === "https://vast.adnet.example/inline.xml") {
            return new Response(inlineXml, {
              status: 200,
              headers: { "Content-Type": "application/xml" },
            });
          }
          if (s === "https://vast.adnet.example/ssrf-redirect.xml") {
            return new Response("", {
              status: 302,
              headers: { Location: "http://127.0.0.1:8080/internal" },
            });
          }
          return new Response("", { status: 404 });
        };

        const vastRes = await vastMod.resolveVastTag(
          "https://vast.adnet.example/wrapper.xml",
          "preroll",
          mockVastFetch,
        );
        assert.equal(vastRes.ok, true);
        assert.equal(vastRes.creative.mediaUrl, "https://cdn.adnet.example/ad-720p.mp4");
        assert.equal(vastRes.creative.mediaType, "video/mp4");
        assert.equal(vastRes.creative.durationSeconds, 15);
        assert.equal(vastRes.creative.skipOffsetSeconds, 5);
        assert.equal(vastRes.creative.adTitle, "Cloud Hosting Promo");
        assert.equal(vastRes.creative.clickThroughUrl, "https://sponsor.example.com/offer?src=sk");
        assert.deepEqual(vastRes.creative.impressions, [
          "https://track.adnet.example/imp-wrapper",
          "https://track.adnet.example/imp-inline",
        ]);
        assert.deepEqual(vastRes.creative.tracking.start, [
          "https://track.adnet.example/start-wrapper",
          "https://track.adnet.example/start-inline",
        ]);
        assert.deepEqual(vastRes.creative.tracking.skip, ["https://track.adnet.example/skip"]);

        // SSRF redirect to loopback is strictly blocked
        const ssrfRes = await vastMod.resolveVastTag(
          "https://vast.adnet.example/ssrf-redirect.xml",
          "preroll",
          mockVastFetch,
        );
        assert.equal(ssrfRes.ok, false);
        assert.equal(ssrfRes.reason, "unsafe_redirect");

        // Worker config exposes sanitized player metadata without leaking raw VAST tag URLs
        const vastEnv = {
          ADS_ENABLED: "true",
          ADS_FRAME_ORIGIN: "https://ads.streamkeeper.loc.cc",
          ADS_ADSTERRA_HOST: "bicea.org/22",
          ADS_ADSTERRA_RECT_KEY: "a1b2c3d4e5f6a7b8c9d0e1f2",
          ADS_VAST_PREROLL_URL: "https://vast.adnet.example/wrapper.xml",
          ADS_PLAYER_MODE: "hybrid",
          ADS_PLAYER_SKIP_SECONDS: "6",
          ADS_PLAYER_COOLDOWN_MINUTES: "12",
          ADS_PLAYER_MIDROLL_MINUTES: "15",
        };
        const pubVast = adsModForVast.getPublicAdsConfig(vastEnv, "US");
        assert.ok(pubVast && pubVast.player);
        assert.equal(pubVast.player.mode, "hybrid");
        assert.equal(pubVast.player.hasVastPreroll, true);
        assert.equal(pubVast.player.skipSeconds, 6);
        assert.equal(pubVast.player.cooldownMinutes, 12);
        assert.equal(pubVast.player.midrollMinutes, 15);
        assert.equal(JSON.stringify(pubVast).includes("vast.adnet.example"), false);

        // Client parsePublicAdsConfig round-trips player metadata & resolves player_instream as 300x250 rect
        const parsedClientAds = adsClientForVast.parsePublicAdsConfig(pubVast);
        assert.deepEqual(parsedClientAds?.player, pubVast.player);
        const instreamPlan = adsClientForVast.resolveAdRenderPlan(
          "player_instream",
          parsedClientAds,
          "unset",
          false,
          "dark",
        );
        assert.equal(instreamPlan.kind, "iframe");
        assert.equal(instreamPlan.width, 300);
        assert.equal(instreamPlan.height, 250);

        // /bff/vast endpoint returns resolved creative & rejects non-GET + SafeFrame lockdown blocks /bff/vast
        const bffVastRes = await vastMod.handleVastRequest(
          new Request("https://streamkeeper.loc.cc/bff/vast?slot=preroll", { method: "GET" }),
          new URL("https://streamkeeper.loc.cc/bff/vast?slot=preroll"),
          vastEnv,
          mockVastFetch,
        );
        assert.equal(bffVastRes.status, 200);
        const bffVastJson = await bffVastRes.json();
        assert.equal(bffVastJson.ok, true);
        assert.equal(bffVastJson.creative.mediaUrl, "https://cdn.adnet.example/ad-720p.mp4");

        const bffVastPost = await vastMod.handleVastRequest(
          new Request("https://streamkeeper.loc.cc/bff/vast", { method: "POST" }),
          new URL("https://streamkeeper.loc.cc/bff/vast"),
          vastEnv,
          mockVastFetch,
        );
        assert.equal(bffVastPost.status, 405);

        const safeFrameVastLock = adsModForVast.handleSafeFrameHostLockdown(
          new Request("https://ads.streamkeeper.loc.cc/bff/vast"),
          new URL("https://ads.streamkeeper.loc.cc/bff/vast"),
          vastEnv,
        );
        assert.ok(safeFrameVastLock && safeFrameVastLock.status === 404);

        // Dynamic CSP appends https: to media-src ONLY when VAST is active
        const mediaCsp = adsModForVast.appendVastMediaSrcToCsp(
          "default-src 'self'; media-src 'self' blob:; frame-src 'self'",
        );
        assert.match(mediaCsp, /media-src 'self' blob: https:;/);
      } finally {
        fs.rmSync(seoMainFile, { force: true });
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    const rmOpts = { force: true, maxRetries: 5, retryDelay: 50 };
    fs.rmSync(probeFile, rmOpts);
    fs.rmSync(queueProbeFile, rmOpts);
    fs.rmSync(uptimeProbeFile, rmOpts);
    fs.rmSync(r2ProbeFile, rmOpts);
    fs.rmSync(geoProbeFile, rmOpts);
    fs.rmSync(adsProbeFile, rmOpts);
    fs.rmSync(vastProbeFile, rmOpts);
    fs.rmSync(adsRevenueProbeFile, rmOpts);
    fs.rmSync(adsClientProbeFile, rmOpts);
    fs.rmSync(seoLocalesProbeFile, rmOpts);
    fs.rmSync(seoWorkerProbeFile, rmOpts);
  }

  console.log("edge BFF session, chunking, PKCE, CSRF & proxy regressions: OK");
});
