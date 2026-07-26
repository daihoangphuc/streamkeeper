import { defineConfig, loadEnv } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { TanStackRouterVite } from "@tanstack/router-plugin/vite"
import path from "node:path"

// The dashboard is a static SPA. In dev it proxies API + media + the SSE stream
// to the running backend (VITE_BACKEND_URL). In prod it ships as static files
// served behind the same Caddy reverse proxy as the backend (same origin), so
// no CORS layer is required.
export default defineConfig(({ mode }) => {
  // loadEnv reads .env files (Vite does NOT put them on process.env in config).
  const env = loadEnv(mode, process.cwd(), "")
  const backend = env.VITE_BACKEND_URL || "http://localhost:8000"
  return {
    plugins: [
      TanStackRouterVite({ target: "react", autoCodeSplitting: true }),
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: { "@": path.resolve(__dirname, "./src") },
    },
    server: {
      port: 5173,
      proxy: {
        "/api": { target: backend, changeOrigin: true },
        "/media": { target: backend, changeOrigin: true },
        "/openapi.json": { target: backend, changeOrigin: true },
      },
    },
    build: {
      outDir: "dist",
      target: "es2022",
      sourcemap: mode !== "production",
      // Bo qua buoc tinh gzip size cua tung chunk sau build. Tren may build nho
      // (CI hoac chinh VPS) buoc nay ton them thoi gian + RAM ma khong doi lai
      // gi: `npm run size:check` da bao cao chi tiet hon.
      reportCompressedSize: false,
      rollupOptions: {
        output: {
          manualChunks(id) {
            const normalizedId = id.replace(/\\/g, "/")
            if (normalizedId.includes("/node_modules/")) {
              if (
                normalizedId.includes("/node_modules/react/") ||
                normalizedId.includes("/node_modules/react-dom/") ||
                normalizedId.includes("/node_modules/scheduler/")
              ) {
                return "react-core"
              }
              if (normalizedId.includes("/node_modules/@tanstack/")) {
                return "tanstack"
              }
              // hls.js only matters on the recording detail page. Its own chunk
              // keeps it out of the initial bundle for every other route.
              if (normalizedId.includes("/node_modules/hls.js/")) {
                return "hls"
              }
            // KHONG gom zod/react-hook-form thanh chunk rieng. Do thuc te cho
            // thay Rolldown don ca cac module vendor dung chung (clsx, cva,
            // tailwind-merge...) vao dung chunk "forms" nay, khien react-core
            // va tanstack import TINH no -> luon nam trong initial load, va
            // 26KB do khong he la zod. De Rolldown tu quyet dinh thi zod di
            // theo cac chunk lazy that su dung form (AddTargetDialog,
            // WebhookForm).
            }
          },
        },
      },
    },
    test: {
      globals: true,
      include: ["src/**/*.{test,spec}.{ts,tsx}"],
      environment: "jsdom",
      setupFiles: ["./vitest.setup.ts"],
      css: true,
    },
  }
})
