/**
 * Repository layer — the single entry point the UI uses for data.
 *
 * Components MUST import from "@/lib/repositories" only. Importing
 * "@/lib/mock/*" directly from a component is forbidden: switching from mock
 * data to the real backend must be an implementation change here, with zero UI
 * edits.
 */
export { targetsRepository } from "./targets";
export { sessionsRepository } from "./sessions";
export { recordingsRepository } from "./recordings";
export { webhooksRepository } from "./webhooks";
export { platformsRepository } from "./platforms";
export { discoveryRepository } from "./discovery";
export { nodesRepository } from "./nodes";
export { usersRepository } from "./users";
