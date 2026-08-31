/**
 * TypeScript mirror cua backend DTOs — SINH TU DONG tu openapi.json.
 *
 * Quy trinh de dong bo BE <-> FE (het drift vi tho tay):
 *   1. Dump spec:  (backend) apps.api.main.app.openapi() -> frontend/openapi.json
 *   2. Codegen:    npm run generate:api
 * File nay chi la lop re-export co ten ngan cho toan bo app dung; KHONG dinh
 * nghia field tay o day nua. Neu field doi, sua BE schema roi chay lai codegen.
 *
 * Ngoai le con giu tay: RecordingListQuery / DiscoverySearchQuery (query params
 * inline trong openapi, khong nam trong components.schemas) va API_LIMITS
 * (hang so UI).
 */
import type { components } from "@/lib/api-schema.gen";

type Schemas = components["schemas"];

/* ------------------------------- entities -------------------------------- */

export type TargetCreate = Schemas["TargetCreate"];
export type TargetUpdate = Schemas["TargetUpdate"];
export type TargetOut = Schemas["TargetOut"];
export type TargetDeleteOut = Schemas["TargetDeleteOut"];
export type TargetStopOut = Schemas["TargetStopOut"];
export type SessionOut = Schemas["SessionOut"];
export type RecordingOut = Schemas["RecordingOut"];
export type RecordingDeleteOut = Schemas["RecordingDeleteOut"];
export type ExportJobOut = Schemas["ExportJobOut"];
export type WebhookCreate = Schemas["WebhookCreate"];
export type WebhookOut = Schemas["WebhookOut"];
export type PlatformOut = Schemas["PlatformOut"];
export type ProfileSuggestionOut = Schemas["ProfileSuggestionOut"];
export type ProfileSearchOut = Schemas["ProfileSearchOut"];
export type PlaybackOut = Schemas["PlaybackOut"];
export type MediaUrlOut = Schemas["MediaUrlOut"];
export type EventsTicketOut = Schemas["EventsTicketOut"];

/** Doc references `QualityPref` — sinh tu dung enum cua BE. */
export type QualityPref = Schemas["QualityPref"];
/** Doc references `EventType` — sinh tu dung enum cua BE. */
export type EventType = Schemas["EventType"];

export type Uuid = string;
export type UtcDatetime = string;

/* --------------------------- query param types --------------------------- */

export type RecordingListQuery = {
  target_id?: Uuid;
  /** ge=1, le=200, default 50 */
  limit?: number;
  /** ge=0, default 0 */
  offset?: number;
};

export type DiscoverySearchQuery = {
  /** max_length=80 */
  q?: string;
  /** default 'tiktok' */
  platform?: string;
  /** ge=1, le=20 */
  limit?: number;
};

/* -------------------------- documented constraints ------------------------ */

export const API_LIMITS = {
  checkIntervalSeconds: { min: 5, max: 3600 },
  discoveryQueryMaxLength: 80,
  discoveryLimit: { min: 1, max: 20 },
  recordingsLimit: { min: 1, max: 200, default: 50 },
} as const;
