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
      sourcemap: mode !== "production",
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
              if (normalizedId.includes("/node_modules/recharts/")) {
                return "charts"
              }
              if (normalizedId.includes("/node_modules/@vidstack/")) {
                return "player"
              }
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
