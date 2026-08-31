/**
 * In-memory mock dataset shaped exactly like the documented DTOs.
 *
 * Referential integrity is real: every recording points at a session that
 * exists, every session points at a target that exists, and webhooks scoped to
 * a target reference a real target id. `assertReferentialIntegrity()` runs in
 * dev so a bad edit fails loudly instead of producing orphan rows.
 */

import type {
  PlatformOut,
  ProfileSuggestionOut,
  RecordingOut,
  SessionOut,
  TargetOut,
  WebhookOut,
} from "@/lib/api-types";

/** Deterministic UUID-shaped ids so links stay stable across reloads. */
export function uuid(kind: string, index: number): string {
  const seed = `${kind}${index}`;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  const hex = (n: number, len: number) => n.toString(16).padStart(len, "0").slice(0, len);
  return [
    hex(hash, 8),
    hex(hash >>> 4, 4),
    `4${hex(hash >>> 8, 3)}`,
    `8${hex(hash >>> 12, 3)}`,
    hex(hash * (index + 7), 12),
  ].join("-");
}

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const day = (minutesAgo: number) =>
  new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 10);

export const mockPlatforms: PlatformOut[] = [
  { code: "tiktok", display_name: "TikTok", is_enabled: true },
  { code: "dummy", display_name: "Dummy (test)", is_enabled: false },
];

const USERNAMES = [
  "luna.streams",
  "kai_live",
  "mira.codes",
  "nightowl.tv",
  "pixel.punk",
  "sora.beats",
  "tuan.gaming",
  "vy.cooks",
  "echo.rider",
  "nova.talks",
];

export const mockTargets: TargetOut[] = USERNAMES.map((username, i) => {
  const live = i < 3;
  const paused = i === 7 || i === 9;
  return {
    id: uuid("target", i),
    platform: "tiktok",
    username,
    display_name: username
      .split(/[._]/)
      .map((p) => p[0].toUpperCase() + p.slice(1))
      .join(" "),
    avatar_url: null,
    status: paused ? "paused" : live ? "recording" : "idle",
    quality_pref: (["source", "fhd", "hd", "sd"] as const)[i % 4],
    check_interval_seconds: [60, 60, 120, 300, 60, 900, 60, 300, 120, 60][i],
    last_checked_at: iso(1 + i),
    last_live_at: live ? iso(20 + i * 3) : i % 2 === 0 ? iso(600 + i * 120) : null,
    is_live: live,
  };
});

type SessionSeed = { targetIndex: number; status: string; minutesAgo: number; ended?: boolean };

const SESSION_SEEDS: SessionSeed[] = [
  { targetIndex: 0, status: "recording", minutesAgo: 42 },
  { targetIndex: 1, status: "recording", minutesAgo: 18 },
  { targetIndex: 2, status: "recording", minutesAgo: 96 },
  { targetIndex: 0, status: "completed", minutesAgo: 1500, ended: true },
  { targetIndex: 0, status: "completed", minutesAgo: 3000, ended: true },
  { targetIndex: 1, status: "completed", minutesAgo: 2100, ended: true },
  { targetIndex: 2, status: "failed", minutesAgo: 2600, ended: true },
  { targetIndex: 3, status: "completed", minutesAgo: 4300, ended: true },
  { targetIndex: 4, status: "completed", minutesAgo: 5200, ended: true },
  { targetIndex: 5, status: "completed", minutesAgo: 6100, ended: true },
  { targetIndex: 6, status: "failed", minutesAgo: 7000, ended: true },
  { targetIndex: 8, status: "completed", minutesAgo: 8000, ended: true },
  { targetIndex: 9, status: "completed", minutesAgo: 9000, ended: true },
];

export const mockSessions: SessionOut[] = SESSION_SEEDS.map((seed, i) => {
  const target = mockTargets[seed.targetIndex];
  const durationMinutes = 35 + (i % 5) * 20;
  return {
    id: uuid("session", i),
    target_id: target.id,
    status: seed.status,
    room_external_id: `room_${7_000_000 + i * 137}`,
    worker_id: `worker-${(i % 3) + 1}`,
    started_at: iso(seed.minutesAgo),
    ended_at: seed.ended ? iso(Math.max(0, seed.minutesAgo - durationMinutes)) : null,
    heartbeat_at: seed.ended ? null : iso(0.2),
    quality: target.quality_pref,
    error_message:
      seed.status === "failed" ? "upstream closed the connection after 3 retries" : null,
    created_at: iso(seed.minutesAgo + 1),
  };
});

type RecordingSeed = { sessionIndex: number; format: "mp4" | "hls"; state?: string };

const RECORDING_SEEDS: RecordingSeed[] = [
  { sessionIndex: 3, format: "mp4" },
  { sessionIndex: 4, format: "hls" },
  { sessionIndex: 5, format: "mp4" },
  { sessionIndex: 7, format: "mp4" },
  { sessionIndex: 8, format: "hls" },
  { sessionIndex: 11, format: "mp4", state: "deleting" },
  { sessionIndex: 12, format: "mp4" },
];

export const mockRecordings: RecordingOut[] = RECORDING_SEEDS.map((seed, i) => {
  const session = mockSessions[seed.sessionIndex];
  const target = mockTargets.find((t) => t.id === session.target_id)!;
  const started = session.started_at ?? new Date().toISOString();
  const minutesAgo = (Date.now() - new Date(started).getTime()) / 60_000;
  const deleting = seed.state === "deleting";
  const filename = seed.format === "hls" ? "index.m3u8" : "output.mp4";
  return {
    id: uuid("recording", i),
    session_id: session.id,
    storage_key: `recordings/${target.username}/${day(minutesAgo)}/session-${seed.sessionIndex + 1}/${filename}`,
    thumbnail_key:
      i % 4 === 3
        ? null
        : `recordings/${target.username}/${day(minutesAgo)}/session-${seed.sessionIndex + 1}/thumb.jpg`,
    file_size_bytes:
      [1_842_000_000, 3_120_000_000, 764_000_000, 2_410_000_000, 5_030_000_000, 921_000_000, null][
        i
      ] ?? 1_000_000_000,
    duration_seconds: [4_320, 7_260, 1_860, 5_400, 9_180, 2_100, null][i] ?? 3_600,
    resolution: i % 5 === 4 ? null : ["1920x1080", "1280x720", "1080x1920"][i % 3],
    video_codec: i % 5 === 4 ? null : "h264",
    audio_codec: i % 5 === 4 ? null : "aac",
    format: seed.format,
    storage_tier: i % 3 === 2 ? "telegram" : "local",
    state: seed.state ?? "active",
    delete_progress_done: deleting ? 12 : 0,
    delete_progress_total: deleting ? 20 : 0,
    delete_error: null,
    created_at: session.ended_at ?? started,
  };
});

export const mockWebhooks: WebhookOut[] = [
  {
    id: uuid("webhook", 0),
    url: "https://hooks.example.com/streamkeeper/all",
    event_types: ["target.went_live", "recording.completed", "recording.failed"],
    target_id: null,
    is_enabled: true,
  },
  {
    id: uuid("webhook", 1),
    url: "https://ops.internal/alerts/streamkeeper",
    event_types: ["recording.failed"],
    target_id: mockTargets[0].id,
    is_enabled: true,
  },
  {
    id: uuid("webhook", 2),
    url: "https://discord.com/api/webhooks/xxxx/yyyy",
    event_types: ["target.went_live"],
    target_id: mockTargets[2].id,
    is_enabled: false,
  },
];

export const mockSuggestions: ProfileSuggestionOut[] = [
  {
    platform: "tiktok",
    username: "aurora.live",
    display_name: "Aurora",
    avatar_url: null,
    follower_count: 1_240_000,
    is_live: true,
    room_id: "room_9001",
    profile_url: "https://www.tiktok.com/@aurora.live",
    verified: true,
  },
  {
    platform: "tiktok",
    username: "binhminh.tv",
    display_name: "Bình Minh TV",
    avatar_url: null,
    follower_count: 318_400,
    is_live: false,
    room_id: null,
    profile_url: "https://www.tiktok.com/@binhminh.tv",
    verified: false,
  },
  {
    platform: "tiktok",
    username: "chill.lofi",
    display_name: null,
    avatar_url: null,
    follower_count: 87_500,
    is_live: false,
    room_id: null,
    profile_url: null,
    verified: false,
  },
  {
    platform: "tiktok",
    username: "dev.daily",
    display_name: "Dev Daily",
    avatar_url: null,
    follower_count: 45_900,
    is_live: true,
    room_id: "room_9042",
    profile_url: "https://www.tiktok.com/@dev.daily",
    verified: false,
  },
  {
    platform: "tiktok",
    username: "emi.karaoke",
    display_name: "Emi",
    avatar_url: null,
    follower_count: null,
    is_live: false,
    room_id: null,
    profile_url: null,
    verified: false,
  },
];

/** Mutable working copy — repositories mutate this, never the seed arrays. */
export const db = {
  platforms: [...mockPlatforms],
  targets: [...mockTargets],
  sessions: [...mockSessions],
  recordings: [...mockRecordings],
  webhooks: [...mockWebhooks],
  suggestions: [...mockSuggestions],
};

export function assertReferentialIntegrity(): void {
  const targetIds = new Set(db.targets.map((t) => t.id));
  const sessionIds = new Set(db.sessions.map((s) => s.id));

  for (const s of db.sessions) {
    if (!targetIds.has(s.target_id))
      throw new Error(`mock-db: session ${s.id} references missing target`);
  }
  for (const r of db.recordings) {
    if (!sessionIds.has(r.session_id))
      throw new Error(`mock-db: recording ${r.id} references missing session`);
  }
  for (const w of db.webhooks) {
    if (w.target_id && !targetIds.has(w.target_id)) {
      throw new Error(`mock-db: webhook ${w.id} references missing target`);
    }
  }
}

if (import.meta.env?.DEV) assertReferentialIntegrity();
