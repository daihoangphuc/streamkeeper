import { writeFileSync } from "node:fs";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";

// StreamKeeper console - STATIC SPA build.
//
// The upstream Lovable template shipped a TanStack Start (SSR + nitro +
// cloudflare) config. Production here is a single 1 GB VPS where the SPA is
// baked into the Caddy image (docker/frontend.Dockerfile) and served as static
// files next to the API reverse proxy, so there is no Node process in prod.
// Building a static bundle keeps the deploy pipeline and the memory budget
// exactly as they were.

// Zero-dependency equivalent of rollup-plugin-visualizer: enabled only when
// PERF_ANALYZE_OUT is set, so production/CI builds are byte-for-byte unchanged.
function perfBundleReport() {
  return {
    name: "perf-bundle-report",
    apply: "build" as const,
    generateBundle(
      _options: unknown,
      bundle: Record<string, { type: string; code?: string; modules?: Record<string, unknown> }>,
    ) {
      const out = process.env.PERF_ANALYZE_OUT;
      if (!out) return;
      const report = Object.entries(bundle).map(([name, item]) => ({
        name,
        type: item.type,
        bytes: item.code?.length ?? 0,
        modules: Object.keys(item.modules ?? {}).filter((m) => m.includes("/node_modules/")),
      }));
      writeFileSync(out, JSON.stringify(report, null, 2), "utf-8");
    },
  };
}

export default defineConfig(({ mode }) => {
  // loadEnv reads .env files (Vite does NOT expose them on process.env here).
  const env = loadEnv(mode, process.cwd(), "");
  const isProd = mode === "production";
  const backend = env.VITE_BACKEND_URL || "http://localhost:8000";

  // Hard defaults so a production image can never be built pointing at
  // localhost or, worse, silently shipping the mock transport:
  //  - same-origin API ("/") because Caddy proxies /api and /media
  //  - mock API disabled
  const apiBaseUrl = env.VITE_API_BASE_URL || (isProd ? "/" : backend);

  return {
    plugins: [
      tanstackRouter({
        target: "react",
        autoCodeSplitting: true,
        codeSplittingOptions: {
          splitBehavior: ({ routeId }) => {
            if (routeId === "/") return [];
          },
        },
        routesDirectory: "./src/routes",
        generatedRouteTree: "./src/routeTree.gen.ts",
      }),
      react(),
      tailwindcss(),
      perfBundleReport(),
    ],
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
        // StreamKeeper plays TikTok H.264/HEVC+AAC without DRM/EME or CEA-708 subtitles:
        // hls.light.mjs cuts the HLS player chunk ~35-45% while preserving full hls.d.ts typing.
        "hls.js": "hls.js/dist/hls.light.mjs",
      },
    },
    define: {
      "import.meta.env.VITE_API_BASE_URL": JSON.stringify(apiBaseUrl),
    },
    server: {
      port: 5173,
      proxy: {
        "/api": { target: backend, changeOrigin: true },
        "/media": { target: backend, changeOrigin: true },
      },
    },
    build: {
      outDir: "dist",
      target: "es2022",
      sourcemap: !isProd,
      // Skipping the gzip-size report keeps CI build time and RAM down.
      reportCompressedSize: false,
      chunkSizeWarningLimit: 600,
      rollupOptions: {
        output: {
          manualChunks(id: string) {
            const file = id.replace(/\\/g, "/");
            if (!file.includes("/node_modules/")) return;
            if (
              file.includes("/node_modules/react/") ||
              file.includes("/node_modules/react-dom/") ||
              file.includes("/node_modules/scheduler/")
            ) {
              return "react-core";
            }
            if (file.includes("/node_modules/@tanstack/")) return "tanstack";
            if (file.includes("/node_modules/lucide-react/")) return "icons";
            if (file.includes("/node_modules/date-fns/")) return "date-fns";
            if (file.includes("/node_modules/sonner/")) return "sonner";
            if (file.includes("/node_modules/hls.js/")) return "hls";
          },
        },
      },
    },
  };
});
