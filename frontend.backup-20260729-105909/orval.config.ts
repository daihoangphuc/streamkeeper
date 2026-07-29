import { defineConfig } from "orval"

// Generates the typed API surface from the committed openapi.json so codegen
// works fully offline (no running backend / network needed for CI builds).
// If you have a live backend, point `input.target` at <BACKEND_URL>/openapi.json
// and re-run `npm run generate:api` to reconcile any drift -- the live spec wins.
export default defineConfig({
  streamkeeper: {
    input: { target: "./openapi.json" },
    output: {
      mode: "tags-split",
      target: "./src/api/generated",
      schemas: "./src/api/generated/model",
      client: "react-query",
      biome: false,
      prettier: false,
      clean: true,
      override: {
        mutator: { path: "./src/api/client.ts", name: "customInstance" },
        query: { useQuery: true, useSuspenseQuery: true },
      },
    },
  },
  streamkeeperZod: {
    input: { target: "./openapi.json" },
    output: {
      mode: "tags-split",
      target: "./src/api/generated/zod",
      client: "zod",
      fileExtension: ".zod.ts",
      clean: true,
    },
  },
})
