/*
 * Single import surface for the Orval-generated Zod schemas (client: "zod").
 * Forms reuse these so validation has one source of truth shared with the API
 * layer. Emitted by `npm run generate:api`; gitignored until generated.
 */
export * from "./generated/zod/platforms/platforms.zod"
export * from "./generated/zod/targets/targets.zod"
export * from "./generated/zod/recordings/recordings.zod"
export * from "./generated/zod/webhooks/webhooks.zod"
