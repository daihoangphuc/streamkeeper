import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig, loadEnv } from "vite";

// StreamKeeper console - STATIC SPA build.
//
// The upstream Lovable template shipped a TanStack Start (SSR + nitro +
// cloudflare) config. Production here is a single 1 GB VPS where the SPA is
// baked into the Caddy image (docker/frontend.Dockerfile) and served as static
// files next to the API reverse proxy, so there is no Node process in prod.
// Building a static bundle keeps the deploy pipeline and the memory budget
// exactly as they were.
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
  const useMockApi = env.VITE_USE_MOCK_API || (isProd ? "false" : "true");

  return {
    plugins: [
      tanstackRouter({
        target: "react",
        autoCodeSplitting: true,
        routesDirectory: "./src/routes",
        generatedRouteTree: "./src/routeTree.gen.ts",
      }),
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: { "@": path.resolve(__dirname, "./src") },
    },
    define: {
      "import.meta.env.VITE_API_BASE_URL": JSON.stringify(apiBaseUrl),
      "import.meta.env.VITE_USE_MOCK_API": JSON.stringify(useMockApi),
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
            if (file.includes("/node_modules/recharts/") || file.includes("/node_modules/d3-")) {
              return "charts";
            }
            if (file.includes("/node_modules/@radix-ui/")) return "radix-ui";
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
