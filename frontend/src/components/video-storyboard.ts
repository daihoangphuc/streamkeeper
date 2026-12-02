/**
 * Storyboard WebVTT parser and binary-search cue resolver for scrubbing previews.
 */

export type StoryCue = {
  start: number;
  end: number;
  baseUrl: string;
  x: number | null;
  y: number | null;
  w: number;
  h: number;
};

export type StorySheet = {
  width: number;
  height: number;
  tileW: number;
  tileH: number;
  cols: number;
};

export type StoryData = {
  cues: StoryCue[];
  sheet: StorySheet | null;
  isSprite: boolean;
};

export function formatPlayerTime(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "0:00";
  const seconds = Math.floor(value);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = String(seconds % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}`
    : `${minutes}:${remainder}`;
}

const VTT_TIME_RE = /^(?:(\d+):)?([0-5]?\d):([0-5]?\d(?:\.\d+)?)$/;
const STORYBOARD_SHEET_RE = /# storyboard-sheet:\s*(\d+)x(\d+)\s+tile=(\d+)x(\d+)\s+cols=(\d+)/;

export function parseVttTime(s: string): number | null {
  const m = s.trim().match(VTT_TIME_RE);
  if (!m) return null;
  const h = m[1] ? Number.parseInt(m[1], 10) : 0;
  return h * 3600 + Number.parseInt(m[2], 10) * 60 + Number.parseFloat(m[3]);
}

export function parseStoryboardVtt(text: string): StoryData | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "WEBVTT") return null;
  let sheet: StorySheet | null = null;
  const sheetM = lines.slice(0, 5).join("\n").match(STORYBOARD_SHEET_RE);
  if (sheetM) {
    sheet = {
      width: Number.parseInt(sheetM[1], 10),
      height: Number.parseInt(sheetM[2], 10),
      tileW: Number.parseInt(sheetM[3], 10),
      tileH: Number.parseInt(sheetM[4], 10),
      cols: Number.parseInt(sheetM[5], 10),
    };
  }
  const cues: StoryCue[] = [];
  for (let i = 0; i < lines.length; i++) {
    const arrow = lines[i].indexOf("-->");
    if (arrow < 0) continue;
    const start = parseVttTime(lines[i].slice(0, arrow));
    const end = parseVttTime(lines[i].slice(arrow + 3));
    if (start === null || end === null || end <= start) continue;
    const payload = (lines[i + 1] ?? "").trim();
    if (!payload || payload.startsWith("#")) continue;
    const hash = payload.indexOf("#xywh=");
    if (hash >= 0) {
      const coords = payload
        .slice(hash + 6)
        .split(",")
        .map((v) => Number.parseInt(v, 10));
      if (coords.length === 4 && coords.every((v) => Number.isFinite(v) && v >= 0)) {
        cues.push({
          start,
          end,
          baseUrl: payload.slice(0, hash),
          x: coords[0],
          y: coords[1],
          w: coords[2],
          h: coords[3],
        });
        continue;
      }
    }
    cues.push({ start, end, baseUrl: payload, x: null, y: null, w: 0, h: 0 });
  }
  if (cues.length === 0) return null;
  return { cues, sheet, isSprite: cues.some((c) => c.x !== null) };
}

export function storyCueForTime(cues: StoryCue[], t: number): StoryCue | null {
  if (cues.length === 0) return null;
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (cues[mid].start <= t) lo = mid + 1;
    else hi = mid;
  }
  const k = lo - 1;
  if (k >= 0 && t < cues[k].end) return cues[k];

  const left = k >= 0 ? cues[k] : null;
  const right = k + 1 < cues.length ? cues[k + 1] : null;
  if (!left) return right;
  if (!right) return left;
  const leftDist = t - left.end;
  const rightDist = right.start - t;
  return rightDist < leftDist ? right : left;
}
