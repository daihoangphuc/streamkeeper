/**
 * Zero-dependency client-side HLS (MPEG-TS) -> Fragmented MP4 (fMP4 / ISO-BMFF) remuxer.
 *
 * Offloads HLS-to-MP4 export CPU/RAM/bandwidth completely to the user's browser for
 * standard H.264 + AAC streams, streaming fragments directly to disk via the File System
 * Access API (`showSaveFilePicker`) when available or assembling an in-memory Blob.
 *
 * Any unsupported stream feature (encrypted `#EXT-X-KEY`, `#EXT-X-DISCONTINUITY`,
 * `#EXT-X-MAP`, HEVC, non-AAC audio, missing SPS/PPS, or oversized Blob fallback) throws
 * `UnsupportedClientRemuxError` so callers transparently fall back to server-side export.
 */

export const CLIENT_REMUX_MAX_BLOB_BYTES = 300 * 1024 * 1024; // 300 MB safety ceiling for Blob mode

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const PTS_WRAP = 0x200000000; // 2^33 (90 kHz clock wraps every ~26.5 hours)
const VIDEO_TIMESCALE = 90000;
const DEFAULT_VIDEO_FRAME_DURATION = 3000; // 30 fps fallback at 90 kHz

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
] as const;

const HIGH_PROFILE_IDCS = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

export class UnsupportedClientRemuxError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Client-side MP4 remux unsupported: ${reason}`);
    this.name = "UnsupportedClientRemuxError";
    this.reason = reason;
  }
}

export interface HlsSegmentEntry {
  url: string;
  durationSec: number;
}

export interface ParsedHlsPlaylist {
  segments: HlsSegmentEntry[];
  totalDurationSec: number;
}

export interface ClientRemuxProgress {
  phase: "downloading" | "remuxing" | "done";
  completedSegments: number;
  totalSegments: number;
  bytesWritten: number;
  percent: number;
}

export interface WritableStreamSink {
  write(chunk: Uint8Array<ArrayBuffer>): Promise<void> | void;
  close(): Promise<void> | void;
  abort?(reason?: unknown): Promise<void> | void;
}

export interface RemuxHlsOptions {
  playlistUrl: string;
  estimatedBytes?: number | null;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  writableSink?: WritableStreamSink;
  onProgress?: (progress: ClientRemuxProgress) => void;
  prefetchCount?: number;
}

export interface RemuxHlsResult {
  blob: Blob | null;
  bytesWritten: number;
  segmentCount: number;
  width: number;
  height: number;
  hasAudio: boolean;
  streamedToDisk: boolean;
}

export interface SpsInfo {
  width: number;
  height: number;
  profileIdc: number;
  profileCompat: number;
  levelIdc: number;
}

export interface AudioConfig {
  objectType: number;
  sampleRate: number;
  samplingFreqIndex: number;
  channelConfig: number;
  audioSpecificConfig: Uint8Array<ArrayBuffer>;
}

interface RawVideoSample {
  data: Uint8Array<ArrayBuffer>;
  pts90k: number;
  dts90k: number;
  isKeyframe: boolean;
}

interface RawAudioSample {
  data: Uint8Array<ArrayBuffer>;
  pts90k: number;
}

interface DemuxedSegment {
  videoSamples: RawVideoSample[];
  audioSamples: RawAudioSample[];
  sps: Uint8Array<ArrayBuffer> | null;
  pps: Uint8Array<ArrayBuffer> | null;
  audioConfig: AudioConfig | null;
  hasAudioStream: boolean;
}

/* ----------------------------- abort helper ------------------------------ */

function createAbortError(): Error {
  try {
    return new DOMException("The operation was aborted.", "AbortError");
  } catch {
    const err = new Error("The operation was aborted.");
    err.name = "AbortError";
    return err;
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { name?: string }).name === "AbortError";
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

/* -------------------------- HLS playlist parser -------------------------- */

export function parseHlsMediaPlaylist(
  playlistText: string,
  playlistUrl: string,
): ParsedHlsPlaylist {
  const lines = playlistText.split(/\r?\n/);
  const segments: HlsSegmentEntry[] = [];
  let pendingDuration = 0;
  let totalDurationSec = 0;
  const isAbsolutePlaylist = /^https?:\/\//i.test(playlistUrl);
  const baseUrl = new URL(playlistUrl, "https://streamkeeper.local/");

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#")) {
      if (line.startsWith("#EXT-X-STREAM-INF")) {
        throw new UnsupportedClientRemuxError("master playlist requires variant resolution");
      }
      if (line.startsWith("#EXT-X-KEY:")) {
        if (!/METHOD=NONE\b/i.test(line)) {
          throw new UnsupportedClientRemuxError("encrypted HLS stream (#EXT-X-KEY)");
        }
        continue;
      }
      if (line.startsWith("#EXT-X-DISCONTINUITY")) {
        throw new UnsupportedClientRemuxError("stream contains #EXT-X-DISCONTINUITY");
      }
      if (line.startsWith("#EXT-X-MAP:")) {
        throw new UnsupportedClientRemuxError("stream uses #EXT-X-MAP initialization segment");
      }
      if (line.startsWith("#EXTINF:")) {
        const commaIdx = line.indexOf(",");
        const rawDur = commaIdx >= 0 ? line.slice(8, commaIdx) : line.slice(8);
        const parsed = Number.parseFloat(rawDur);
        pendingDuration = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      }
      continue;
    }

    const resolved = new URL(line, baseUrl);
    const segmentUrl = isAbsolutePlaylist
      ? resolved.toString()
      : `${resolved.pathname}${resolved.search}`;
    segments.push({ url: segmentUrl, durationSec: pendingDuration });
    totalDurationSec += pendingDuration;
    pendingDuration = 0;
  }

  if (segments.length === 0) {
    throw new UnsupportedClientRemuxError("playlist contains no media segments");
  }

  return { segments, totalDurationSec };
}

/* ------------------------ binary & bit utilities ------------------------- */

function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function copyBytes(src: Uint8Array, start = 0, end = src.byteLength): Uint8Array<ArrayBuffer> {
  const len = Math.max(0, end - start);
  const out = new Uint8Array(new ArrayBuffer(len));
  out.set(src.subarray(start, start + len), 0);
  return out;
}

function writeU32(view: DataView, offset: number, val: number): void {
  view.setUint32(offset, val >>> 0, false);
}

function writeI32(view: DataView, offset: number, val: number): void {
  view.setInt32(offset, Math.trunc(val), false);
}

function writeU16(view: DataView, offset: number, val: number): void {
  view.setUint16(offset, val & 0xffff, false);
}

function writeU64(view: DataView, offset: number, val: number): void {
  const safe = Math.max(0, Math.floor(val));
  const hi = Math.floor(safe / 0x100000000);
  const lo = safe - hi * 0x100000000;
  view.setUint32(offset, hi >>> 0, false);
  view.setUint32(offset + 4, lo >>> 0, false);
}

function asciiBytes(str: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(str.length));
  for (let i = 0; i < str.length; i++) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  let payloadSize = 0;
  for (const p of parts) payloadSize += p.byteLength;
  const totalSize = 8 + payloadSize;
  const out = new Uint8Array(new ArrayBuffer(totalSize));
  const view = new DataView(out.buffer);
  writeU32(view, 0, totalSize);
  out[4] = type.charCodeAt(0) & 0xff;
  out[5] = type.charCodeAt(1) & 0xff;
  out[6] = type.charCodeAt(2) & 0xff;
  out[7] = type.charCodeAt(3) & 0xff;
  let offset = 8;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...parts: Uint8Array[]
): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(new ArrayBuffer(4));
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return makeBox(type, header, ...parts);
}

/* --------------------- H.264 RBSP & SPS Exp-Golomb ----------------------- */

function removeEmulationPreventionBytes(nal: Uint8Array): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  let zeros = 0;
  for (let i = 0; i < nal.byteLength; i++) {
    const b = nal[i];
    if (zeros === 2 && b === 0x03) {
      zeros = 0;
      continue;
    }
    out.push(b);
    zeros = b === 0x00 ? zeros + 1 : 0;
  }
  const buf = new Uint8Array(new ArrayBuffer(out.length));
  buf.set(out);
  return buf;
}

class BitReader {
  private readonly data: Uint8Array;
  private bitPos = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  readBits(count: number): number {
    let val = 0;
    for (let i = 0; i < count; i++) {
      val = (val << 1) | this.readBit();
    }
    return val >>> 0;
  }

  readBit(): number {
    const byteIdx = this.bitPos >>> 3;
    if (byteIdx >= this.data.byteLength) return 0;
    const bitIdx = 7 - (this.bitPos & 7);
    this.bitPos++;
    return (this.data[byteIdx] >>> bitIdx) & 1;
  }

  readUE(): number {
    let leadingZeros = 0;
    while (this.bitPos < this.data.byteLength * 8 && this.readBit() === 0) {
      leadingZeros++;
      if (leadingZeros > 31) return 0;
    }
    if (leadingZeros === 0) return 0;
    return ((1 << leadingZeros) - 1 + this.readBits(leadingZeros)) >>> 0;
  }

  readSE(): number {
    const ue = this.readUE();
    const sign = ue & 1 ? 1 : -1;
    return sign * ((ue + 1) >>> 1);
  }

  skipScalingList(size: number): void {
    let lastScale = 8;
    let nextScale = 8;
    for (let j = 0; j < size; j++) {
      if (nextScale !== 0) {
        const deltaScale = this.readSE();
        nextScale = (lastScale + deltaScale + 256) % 256;
      }
      lastScale = nextScale === 0 ? lastScale : nextScale;
    }
  }
}

export function parseH264Sps(spsNal: Uint8Array): SpsInfo {
  if (spsNal.byteLength < 4) {
    throw new UnsupportedClientRemuxError("truncated H.264 SPS NAL unit");
  }
  const rbsp = removeEmulationPreventionBytes(spsNal);
  const profileIdc = rbsp[1] ?? 66;
  const profileCompat = rbsp[2] ?? 0;
  const levelIdc = rbsp[3] ?? 31;

  const br = new BitReader(rbsp.subarray(4));
  let chromaFormatIdc = 1;
  let separateColourPlaneFlag = 0;

  br.readUE(); // seq_parameter_set_id

  if (HIGH_PROFILE_IDCS.has(profileIdc)) {
    chromaFormatIdc = br.readUE();
    if (chromaFormatIdc === 3) {
      separateColourPlaneFlag = br.readBit();
    }
    br.readUE(); // bit_depth_luma_minus8
    br.readUE(); // bit_depth_chroma_minus8
    br.readBit(); // qpprime_y_zero_transform_bypass_flag
    const seqScalingMatrixPresent = br.readBit();
    if (seqScalingMatrixPresent) {
      const count = chromaFormatIdc !== 3 ? 8 : 12;
      for (let i = 0; i < count; i++) {
        if (br.readBit()) {
          br.skipScalingList(i < 6 ? 16 : 64);
        }
      }
    }
  }

  br.readUE(); // log2_max_frame_num_minus4
  const picOrderCntType = br.readUE();
  if (picOrderCntType === 0) {
    br.readUE(); // log2_max_pic_order_cnt_lsb_minus4
  } else if (picOrderCntType === 1) {
    br.readBit(); // delta_pic_order_always_zero_flag
    br.readSE(); // offset_for_non_ref_pic
    br.readSE(); // offset_for_top_to_bottom_field
    const numRefFramesInCycle = Math.min(br.readUE(), 256);
    for (let i = 0; i < numRefFramesInCycle; i++) {
      br.readSE();
    }
  }

  br.readUE(); // max_num_ref_frames
  br.readBit(); // gaps_in_frame_num_value_allowed_flag

  const picWidthInMbsMinus1 = br.readUE();
  const picHeightInMapUnitsMinus1 = br.readUE();
  const frameMbsOnlyFlag = br.readBit();
  if (!frameMbsOnlyFlag) {
    br.readBit(); // mb_adaptive_frame_field_flag
  }
  br.readBit(); // direct_8x8_inference_flag

  let cropLeft = 0;
  let cropRight = 0;
  let cropTop = 0;
  let cropBottom = 0;
  if (br.readBit()) {
    cropLeft = br.readUE();
    cropRight = br.readUE();
    cropTop = br.readUE();
    cropBottom = br.readUE();
  }

  const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
  const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
  const cropUnitX = separateColourPlaneFlag || chromaFormatIdc === 0 ? 1 : subWidthC;
  const cropUnitY =
    (separateColourPlaneFlag || chromaFormatIdc === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);

  const rawWidth = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
  const rawHeight =
    (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
    (cropTop + cropBottom) * cropUnitY;

  return {
    width: rawWidth > 0 && rawWidth <= 16384 ? rawWidth : 1920,
    height: rawHeight > 0 && rawHeight <= 16384 ? rawHeight : 1080,
    profileIdc,
    profileCompat,
    levelIdc,
  };
}

/* ----------------------- Annex-B H.264 NAL splitting --------------------- */

function splitAnnexBNals(payload: Uint8Array): Uint8Array<ArrayBuffer>[] {
  const nals: Uint8Array<ArrayBuffer>[] = [];
  const len = payload.byteLength;
  let i = 0;
  let nalStart = -1;

  while (i < len) {
    if (
      i + 2 < len &&
      payload[i] === 0x00 &&
      payload[i + 1] === 0x00 &&
      (payload[i + 2] === 0x01 ||
        (i + 3 < len && payload[i + 2] === 0x00 && payload[i + 3] === 0x01))
    ) {
      const startCodeLen = payload[i + 2] === 0x01 ? 3 : 4;
      if (nalStart >= 0 && i > nalStart) {
        nals.push(copyBytes(payload, nalStart, i));
      }
      i += startCodeLen;
      nalStart = i;
    } else {
      i++;
    }
  }

  if (nalStart >= 0 && nalStart < len) {
    nals.push(copyBytes(payload, nalStart, len));
  }
  return nals;
}

/* --------------------------- ADTS AAC parser ----------------------------- */

function parseAdtsFrames(
  payload: Uint8Array,
  pesPts90k: number,
): { frames: RawAudioSample[]; config: AudioConfig | null } {
  const frames: RawAudioSample[] = [];
  let config: AudioConfig | null = null;
  let pos = 0;
  const len = payload.byteLength;
  let frameIndex = 0;

  while (pos + 7 <= len) {
    if (payload[pos] !== 0xff || (payload[pos + 1] & 0xf0) !== 0xf0) {
      pos++;
      continue;
    }

    const protectionAbsent = payload[pos + 1] & 0x01;
    const headerLen = protectionAbsent ? 7 : 9;
    const profile = (payload[pos + 2] & 0xc0) >>> 6;
    const samplingFreqIndex = (payload[pos + 2] & 0x3c) >>> 2;
    const channelConfig = ((payload[pos + 2] & 0x01) << 2) | ((payload[pos + 3] & 0xc0) >>> 6);
    const frameLength =
      ((payload[pos + 3] & 0x03) << 11) |
      (payload[pos + 4] << 3) |
      ((payload[pos + 5] & 0xe0) >>> 5);

    if (frameLength <= headerLen || pos + frameLength > len) {
      break;
    }

    const sampleRate = ADTS_SAMPLE_RATES[samplingFreqIndex];
    if (!sampleRate) {
      throw new UnsupportedClientRemuxError(
        `unsupported AAC sample rate index ${samplingFreqIndex}`,
      );
    }

    if (!config) {
      const objectType = profile + 1;
      const asc = new Uint8Array(new ArrayBuffer(2));
      asc[0] = ((objectType & 0x1f) << 3) | ((samplingFreqIndex & 0x0e) >>> 1);
      asc[1] = ((samplingFreqIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3);
      config = {
        objectType,
        sampleRate,
        samplingFreqIndex,
        channelConfig: channelConfig || 2,
        audioSpecificConfig: asc,
      };
    }

    const frameDuration90k = (1024 * VIDEO_TIMESCALE) / sampleRate;
    const framePts90k = pesPts90k + Math.round(frameIndex * frameDuration90k);
    frames.push({
      data: copyBytes(payload, pos + headerLen, pos + frameLength),
      pts90k: framePts90k,
    });
    frameIndex++;
    pos += frameLength;
  }

  return { frames, config };
}

/* --------------------------- MPEG-TS demuxer ----------------------------- */

function parsePesTimestamp33(buf: Uint8Array, offset: number): number {
  const b0 = buf[offset] & 0x0e;
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2] & 0xfe;
  const b3 = buf[offset + 3];
  const b4 = buf[offset + 4] & 0xfe;
  return b0 * 536870912 + (b1 << 22) + (b2 << 14) + (b3 << 7) + (b4 >>> 1);
}

class TimestampUnwrapper {
  private refTs: number | null = null;

  unwrap(raw33: number): number {
    if (this.refTs === null) {
      this.refTs = raw33;
      return raw33;
    }
    const wraps = Math.round((this.refTs - raw33) / PTS_WRAP);
    const unwrapped = raw33 + wraps * PTS_WRAP;
    if (unwrapped > this.refTs) {
      this.refTs = unwrapped;
    }
    return unwrapped;
  }
}

class MpegTsDemuxer {
  private pmtPid = -1;
  private videoPid = -1;
  private audioPid = -1;
  private readonly tsUnwrapper = new TimestampUnwrapper();

  demuxSegment(segmentData: Uint8Array): DemuxedSegment {
    const startOffset = this.findSyncOffset(segmentData);
    if (startOffset < 0) {
      throw new UnsupportedClientRemuxError("segment is not a valid 188-byte MPEG-TS stream");
    }

    const videoChunks: Uint8Array[] = [];
    const audioChunks: Uint8Array[] = [];
    const videoSamples: RawVideoSample[] = [];
    const audioSamples: RawAudioSample[] = [];
    let sps: Uint8Array<ArrayBuffer> | null = null;
    let pps: Uint8Array<ArrayBuffer> | null = null;
    let audioConfig: AudioConfig | null = null;

    const flushVideoPes = () => {
      if (videoChunks.length === 0) return;
      const pes = concatBytes(videoChunks);
      videoChunks.length = 0;
      const parsed = this.parsePesPacket(pes);
      if (!parsed) return;
      const nals = splitAnnexBNals(parsed.payload);
      if (nals.length === 0) return;

      const sampleParts: Uint8Array[] = [];
      let isKeyframe = false;
      for (const nal of nals) {
        if (nal.byteLength === 0) continue;
        const nalType = nal[0] & 0x1f;
        if (nalType === 7) {
          sps = nal;
          continue;
        }
        if (nalType === 8) {
          pps = nal;
          continue;
        }
        if (nalType === 9 || nalType === 12) {
          // AUD / filler data omitted from ISO-BMFF sample payload
          continue;
        }
        if (nalType === 5) {
          isKeyframe = true;
        }
        const lenPrefix = new Uint8Array(new ArrayBuffer(4));
        writeU32(new DataView(lenPrefix.buffer), 0, nal.byteLength);
        sampleParts.push(lenPrefix, nal);
      }

      if (sampleParts.length > 0) {
        videoSamples.push({
          data: concatBytes(sampleParts),
          pts90k: parsed.pts90k,
          dts90k: parsed.dts90k,
          isKeyframe,
        });
      }
    };

    const flushAudioPes = () => {
      if (audioChunks.length === 0) return;
      const pes = concatBytes(audioChunks);
      audioChunks.length = 0;
      const parsed = this.parsePesPacket(pes);
      if (!parsed) return;
      const adts = parseAdtsFrames(parsed.payload, parsed.pts90k);
      if (adts.config && !audioConfig) {
        audioConfig = adts.config;
      }
      for (const frame of adts.frames) {
        audioSamples.push(frame);
      }
    };

    for (
      let offset = startOffset;
      offset + TS_PACKET_SIZE <= segmentData.byteLength;
      offset += TS_PACKET_SIZE
    ) {
      if (segmentData[offset] !== TS_SYNC_BYTE) {
        continue;
      }

      const payloadUnitStart = (segmentData[offset + 1] & 0x40) !== 0;
      const pid = ((segmentData[offset + 1] & 0x1f) << 8) | segmentData[offset + 2];
      const afc = (segmentData[offset + 3] & 0x30) >>> 4;

      if ((afc & 0x01) === 0) continue; // no payload
      let payloadStart = offset + 4;
      if ((afc & 0x02) !== 0) {
        const adaptLen = segmentData[offset + 4];
        payloadStart = offset + 5 + adaptLen;
      }
      const payloadEnd = offset + TS_PACKET_SIZE;
      if (payloadStart >= payloadEnd) continue;

      const payload = segmentData.subarray(payloadStart, payloadEnd);

      if (pid === 0) {
        this.parsePat(payload, payloadUnitStart);
      } else if (pid === this.pmtPid && this.pmtPid >= 0) {
        this.parsePmt(payload, payloadUnitStart);
      } else if (pid === this.videoPid && this.videoPid >= 0) {
        if (payloadUnitStart) flushVideoPes();
        videoChunks.push(payload);
      } else if (pid === this.audioPid && this.audioPid >= 0) {
        if (payloadUnitStart) flushAudioPes();
        audioChunks.push(payload);
      }
    }

    flushVideoPes();
    flushAudioPes();

    return {
      videoSamples,
      audioSamples,
      sps,
      pps,
      audioConfig,
      hasAudioStream: this.audioPid >= 0,
    };
  }

  private findSyncOffset(data: Uint8Array): number {
    if (data.byteLength < TS_PACKET_SIZE) return -1;
    const maxScan = Math.min(data.byteLength - TS_PACKET_SIZE, TS_PACKET_SIZE * 2);
    for (let i = 0; i <= maxScan; i++) {
      if (data[i] !== TS_SYNC_BYTE) continue;
      if (i + TS_PACKET_SIZE >= data.byteLength || data[i + TS_PACKET_SIZE] === TS_SYNC_BYTE) {
        if (
          i + TS_PACKET_SIZE * 2 >= data.byteLength ||
          data[i + TS_PACKET_SIZE * 2] === TS_SYNC_BYTE
        ) {
          return i;
        }
      }
    }
    return -1;
  }

  private parsePat(payload: Uint8Array, payloadUnitStart: boolean): void {
    let start = 0;
    if (payloadUnitStart) {
      if (payload.byteLength < 1) return;
      start = 1 + payload[0];
    }
    if (start + 8 > payload.byteLength || payload[start] !== 0x00) return;
    const sectionLen = ((payload[start + 1] & 0x0f) << 8) | payload[start + 2];
    const sectionEnd = Math.min(payload.byteLength, start + 3 + sectionLen - 4);

    for (let pos = start + 8; pos + 4 <= sectionEnd; pos += 4) {
      const programNum = (payload[pos] << 8) | payload[pos + 1];
      const pid = ((payload[pos + 2] & 0x1f) << 8) | payload[pos + 3];
      if (programNum !== 0) {
        this.pmtPid = pid;
        return;
      }
    }
  }

  private parsePmt(payload: Uint8Array, payloadUnitStart: boolean): void {
    let start = 0;
    if (payloadUnitStart) {
      if (payload.byteLength < 1) return;
      start = 1 + payload[0];
    }
    if (start + 12 > payload.byteLength || payload[start] !== 0x02) return;
    const sectionLen = ((payload[start + 1] & 0x0f) << 8) | payload[start + 2];
    const programInfoLen = ((payload[start + 10] & 0x0f) << 8) | payload[start + 11];
    const sectionEnd = Math.min(payload.byteLength, start + 3 + sectionLen - 4);

    let pos = start + 12 + programInfoLen;
    while (pos + 5 <= sectionEnd) {
      const streamType = payload[pos];
      const elemPid = ((payload[pos + 1] & 0x1f) << 8) | payload[pos + 2];
      const esInfoLen = ((payload[pos + 3] & 0x0f) << 8) | payload[pos + 4];
      pos += 5 + esInfoLen;

      if (streamType === 0x1b) {
        this.videoPid = elemPid;
      } else if (streamType === 0x0f) {
        this.audioPid = elemPid;
      } else if (streamType === 0x24) {
        throw new UnsupportedClientRemuxError("HEVC (H.265 / stream_type 0x24) video codec");
      } else if (streamType === 0x01 || streamType === 0x02 || streamType === 0x10) {
        throw new UnsupportedClientRemuxError(
          `unsupported video codec (stream_type 0x${streamType.toString(16)})`,
        );
      } else if (
        streamType === 0x03 ||
        streamType === 0x04 ||
        streamType === 0x11 ||
        streamType === 0x81 ||
        streamType === 0x87
      ) {
        throw new UnsupportedClientRemuxError(
          `unsupported audio codec (stream_type 0x${streamType.toString(16)})`,
        );
      }
    }
  }

  private parsePesPacket(
    pes: Uint8Array,
  ): { payload: Uint8Array; pts90k: number; dts90k: number } | null {
    if (pes.byteLength < 9 || pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) {
      return null;
    }
    const ptsDtsFlags = (pes[7] & 0xc0) >>> 6;
    const headerDataLen = pes[8];
    const payloadStart = 9 + headerDataLen;
    if (payloadStart > pes.byteLength) return null;

    let pts90k = 0;
    let dts90k = 0;
    if (ptsDtsFlags === 0x02 && pes.byteLength >= 14) {
      const unwrapped = this.tsUnwrapper.unwrap(parsePesTimestamp33(pes, 9));
      pts90k = unwrapped;
      dts90k = unwrapped;
    } else if (ptsDtsFlags === 0x03 && pes.byteLength >= 19) {
      const rawPts = parsePesTimestamp33(pes, 9);
      const rawDts = parsePesTimestamp33(pes, 14);
      dts90k = this.tsUnwrapper.unwrap(rawDts);
      pts90k = this.tsUnwrapper.unwrap(rawPts);
    }

    return {
      payload: pes.subarray(payloadStart),
      pts90k,
      dts90k,
    };
  }
}

/* --------------------- ISO-BMFF fMP4 init & fragments -------------------- */

function buildMvhd(hasAudio: boolean): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(new ArrayBuffer(96));
  const v = new DataView(body.buffer);
  writeU32(v, 8, VIDEO_TIMESCALE);
  writeU32(v, 16, 0x00010000); // rate 1.0
  writeU16(v, 20, 0x0100); // volume 1.0
  // Unity matrix at offset 32
  writeU32(v, 32, 0x00010000);
  writeU32(v, 48, 0x00010000);
  writeU32(v, 64, 0x40000000);
  writeU32(v, 92, hasAudio ? 3 : 2); // next_track_ID
  return makeFullBox("mvhd", 0, 0, body);
}

function buildTkhd(
  trackId: number,
  width: number,
  height: number,
  isAudio: boolean,
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(new ArrayBuffer(80));
  const v = new DataView(body.buffer);
  writeU32(v, 8, trackId);
  writeU16(v, 32, isAudio ? 0x0100 : 0);
  // Unity matrix at offset 36
  writeU32(v, 36, 0x00010000);
  writeU32(v, 52, 0x00010000);
  writeU32(v, 68, 0x40000000);
  writeU32(v, 72, (width & 0xffff) << 16);
  writeU32(v, 76, (height & 0xffff) << 16);
  return makeFullBox("tkhd", 0, 0x000003, body);
}

function buildMdhd(timescale: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(new ArrayBuffer(20));
  const v = new DataView(body.buffer);
  writeU32(v, 8, timescale);
  writeU16(v, 16, 0x55c4); // 'und'
  return makeFullBox("mdhd", 0, 0, body);
}

function buildHdlr(handlerType: "vide" | "soun", name: string): Uint8Array<ArrayBuffer> {
  const prefix = new Uint8Array(new ArrayBuffer(20));
  prefix.set(asciiBytes(handlerType), 4);
  return makeFullBox("hdlr", 0, 0, prefix, asciiBytes(`${name}\0`));
}

function buildDinf(): Uint8Array<ArrayBuffer> {
  const urlBox = makeFullBox("url ", 0, 1);
  const entryCount = new Uint8Array(new ArrayBuffer(4));
  writeU32(new DataView(entryCount.buffer), 0, 1);
  return makeBox("dinf", makeFullBox("dref", 0, 0, entryCount, urlBox));
}

function buildEmptySampleTables(): Uint8Array<ArrayBuffer>[] {
  const zero4 = new Uint8Array(new ArrayBuffer(4));
  const zero8 = new Uint8Array(new ArrayBuffer(8));
  return [
    makeFullBox("stts", 0, 0, zero4),
    makeFullBox("stsc", 0, 0, zero4),
    makeFullBox("stsz", 0, 0, zero8),
    makeFullBox("stco", 0, 0, zero4),
  ];
}

function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(11 + sps.byteLength + pps.byteLength));
  buf[0] = 1; // configurationVersion
  buf[1] = sps[1] ?? 0x42; // AVCProfileIndication
  buf[2] = sps[2] ?? 0x00; // profile_compatibility
  buf[3] = sps[3] ?? 0x1f; // AVCLevelIndication
  buf[4] = 0xff; // 4-byte NAL lengthSizeMinusOne = 3
  buf[5] = 0xe1; // numOfSequenceParameterSets = 1
  buf[6] = (sps.byteLength >>> 8) & 0xff;
  buf[7] = sps.byteLength & 0xff;
  buf.set(sps, 8);
  const ppsOffset = 8 + sps.byteLength;
  buf[ppsOffset] = 1; // numOfPictureParameterSets = 1
  buf[ppsOffset + 1] = (pps.byteLength >>> 8) & 0xff;
  buf[ppsOffset + 2] = pps.byteLength & 0xff;
  buf.set(pps, ppsOffset + 3);
  return makeBox("avcC", buf);
}

function buildVideoTrack(
  sps: Uint8Array,
  pps: Uint8Array,
  spsInfo: SpsInfo,
): Uint8Array<ArrayBuffer> {
  const avc1Header = new Uint8Array(new ArrayBuffer(78));
  const v = new DataView(avc1Header.buffer);
  writeU16(v, 6, 1); // data_reference_index
  writeU16(v, 24, spsInfo.width);
  writeU16(v, 26, spsInfo.height);
  writeU32(v, 28, 0x00480000); // 72 dpi
  writeU32(v, 32, 0x00480000);
  writeU16(v, 40, 1); // frame_count
  writeU16(v, 74, 0x0018); // depth
  writeU16(v, 76, 0xffff); // pre_defined = -1

  const avc1 = makeBox("avc1", avc1Header, buildAvcC(sps, pps));
  const count1 = new Uint8Array(new ArrayBuffer(4));
  writeU32(new DataView(count1.buffer), 0, 1);
  const stsd = makeFullBox("stsd", 0, 0, count1, avc1);

  const stbl = makeBox("stbl", stsd, ...buildEmptySampleTables());
  const vmhd = makeFullBox("vmhd", 0, 1, new Uint8Array(new ArrayBuffer(8)));
  const minf = makeBox("minf", vmhd, buildDinf(), stbl);
  const mdia = makeBox("mdia", buildMdhd(VIDEO_TIMESCALE), buildHdlr("vide", "VideoHandler"), minf);
  return makeBox("trak", buildTkhd(1, spsInfo.width, spsInfo.height, false), mdia);
}

function buildEsds(audioConfig: AudioConfig): Uint8Array<ArrayBuffer> {
  const asc = audioConfig.audioSpecificConfig;
  const esdsBody = new Uint8Array(new ArrayBuffer(25 + asc.byteLength));
  let i = 0;
  // ES_Descriptor
  esdsBody[i++] = 0x03;
  esdsBody[i++] = 23 + asc.byteLength;
  esdsBody[i++] = 0x00; // ES_ID hi
  esdsBody[i++] = 0x02; // ES_ID lo
  esdsBody[i++] = 0x00; // flags
  // DecoderConfigDescriptor
  esdsBody[i++] = 0x04;
  esdsBody[i++] = 15 + asc.byteLength;
  esdsBody[i++] = 0x40; // MPEG-4 Audio
  esdsBody[i++] = 0x15; // Audio stream
  esdsBody[i++] = 0x00; // bufferSizeDB
  esdsBody[i++] = 0x00;
  esdsBody[i++] = 0x00;
  // maxBitrate = 128000
  esdsBody[i++] = 0x00;
  esdsBody[i++] = 0x01;
  esdsBody[i++] = 0xf4;
  esdsBody[i++] = 0x00;
  // avgBitrate = 128000
  esdsBody[i++] = 0x00;
  esdsBody[i++] = 0x01;
  esdsBody[i++] = 0xf4;
  esdsBody[i++] = 0x00;
  // DecoderSpecificInfo
  esdsBody[i++] = 0x05;
  esdsBody[i++] = asc.byteLength;
  esdsBody.set(asc, i);
  i += asc.byteLength;
  // SLConfigDescriptor
  esdsBody[i++] = 0x06;
  esdsBody[i++] = 0x01;
  esdsBody[i++] = 0x02;

  return makeFullBox("esds", 0, 0, esdsBody);
}

function buildAudioTrack(audioConfig: AudioConfig): Uint8Array<ArrayBuffer> {
  const mp4aHeader = new Uint8Array(new ArrayBuffer(28));
  const v = new DataView(mp4aHeader.buffer);
  writeU16(v, 6, 1); // data_reference_index
  writeU16(v, 16, audioConfig.channelConfig || 2);
  writeU16(v, 18, 16); // sampleSize
  writeU32(v, 24, ((audioConfig.sampleRate & 0xffff) << 16) >>> 0);

  const mp4a = makeBox("mp4a", mp4aHeader, buildEsds(audioConfig));
  const count1 = new Uint8Array(new ArrayBuffer(4));
  writeU32(new DataView(count1.buffer), 0, 1);
  const stsd = makeFullBox("stsd", 0, 0, count1, mp4a);

  const stbl = makeBox("stbl", stsd, ...buildEmptySampleTables());
  const smhd = makeFullBox("smhd", 0, 0, new Uint8Array(new ArrayBuffer(4)));
  const minf = makeBox("minf", smhd, buildDinf(), stbl);
  const mdia = makeBox(
    "mdia",
    buildMdhd(audioConfig.sampleRate),
    buildHdlr("soun", "SoundHandler"),
    minf,
  );
  return makeBox("trak", buildTkhd(2, 0, 0, true), mdia);
}

function buildTrex(trackId: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(new ArrayBuffer(20));
  const v = new DataView(body.buffer);
  writeU32(v, 0, trackId);
  writeU32(v, 4, 1); // default_sample_description_index
  return makeFullBox("trex", 0, 0, body);
}

export function buildInitSegment(
  sps: Uint8Array,
  pps: Uint8Array,
  spsInfo: SpsInfo,
  audioConfig: AudioConfig | null,
): Uint8Array<ArrayBuffer> {
  const ftypBody = new Uint8Array(new ArrayBuffer(28));
  ftypBody.set(asciiBytes("isom"), 0);
  writeU32(new DataView(ftypBody.buffer), 4, 0x200);
  ftypBody.set(asciiBytes("isom"), 8);
  ftypBody.set(asciiBytes("iso2"), 12);
  ftypBody.set(asciiBytes("avc1"), 16);
  ftypBody.set(asciiBytes("iso5"), 20);
  ftypBody.set(asciiBytes("mp41"), 24);
  const ftyp = makeBox("ftyp", ftypBody);

  const hasAudio = audioConfig !== null;
  const moovParts: Uint8Array[] = [buildMvhd(hasAudio), buildVideoTrack(sps, pps, spsInfo)];
  const mvexParts: Uint8Array[] = [buildTrex(1)];
  if (audioConfig) {
    moovParts.push(buildAudioTrack(audioConfig));
    mvexParts.push(buildTrex(2));
  }
  moovParts.push(makeBox("mvex", ...mvexParts));
  const moov = makeBox("moov", ...moovParts);

  return concatBytes([ftyp, moov]);
}

interface FragmentVideoSample {
  data: Uint8Array<ArrayBuffer>;
  duration: number;
  cts: number;
  isKeyframe: boolean;
}

interface FragmentAudioSample {
  data: Uint8Array<ArrayBuffer>;
  duration: number;
}

function buildTfhd(trackId: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(new ArrayBuffer(4));
  writeU32(new DataView(body.buffer), 0, trackId);
  return makeFullBox("tfhd", 0, 0x020000, body); // default-base-is-moof
}

function buildTfdt(baseDecodeTime: number): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(new ArrayBuffer(8));
  writeU64(new DataView(body.buffer), 0, baseDecodeTime);
  return makeFullBox("tfdt", 1, 0, body);
}

function buildVideoTrun(
  samples: ReadonlyArray<FragmentVideoSample>,
  dataOffset: number,
): Uint8Array<ArrayBuffer> {
  // version 1 supports signed 32-bit sample_composition_time_offset
  const body = new Uint8Array(new ArrayBuffer(8 + samples.length * 16));
  const v = new DataView(body.buffer);
  writeU32(v, 0, samples.length);
  writeI32(v, 4, dataOffset);
  let pos = 8;
  for (const s of samples) {
    writeU32(v, pos, s.duration);
    writeU32(v, pos + 4, s.data.byteLength);
    writeU32(v, pos + 8, s.isKeyframe ? 0x02000000 : 0x01010000);
    writeI32(v, pos + 12, s.cts);
    pos += 16;
  }
  return makeFullBox("trun", 1, 0x000f01, body);
}

function buildAudioTrun(
  samples: ReadonlyArray<FragmentAudioSample>,
  dataOffset: number,
): Uint8Array<ArrayBuffer> {
  const body = new Uint8Array(new ArrayBuffer(8 + samples.length * 8));
  const v = new DataView(body.buffer);
  writeU32(v, 0, samples.length);
  writeI32(v, 4, dataOffset);
  let pos = 8;
  for (const s of samples) {
    writeU32(v, pos, s.duration);
    writeU32(v, pos + 4, s.data.byteLength);
    pos += 8;
  }
  return makeFullBox("trun", 0, 0x000301, body);
}

function buildMediaFragment(
  sequenceNumber: number,
  videoSamples: ReadonlyArray<FragmentVideoSample>,
  videoBaseDecodeTime: number,
  audioSamples: ReadonlyArray<FragmentAudioSample>,
  audioBaseDecodeTime: number,
): Uint8Array<ArrayBuffer> | null {
  if (videoSamples.length === 0 && audioSamples.length === 0) return null;

  const mfhdBody = new Uint8Array(new ArrayBuffer(4));
  writeU32(new DataView(mfhdBody.buffer), 0, sequenceNumber);
  const mfhd = makeFullBox("mfhd", 0, 0, mfhdBody);

  let videoPayloadBytes = 0;
  for (const s of videoSamples) videoPayloadBytes += s.data.byteLength;

  // First pass to know exact moof size, then finalize with exact trun data_offsets
  const buildMoofWithOffsets = (
    videoOffset: number,
    audioOffset: number,
  ): Uint8Array<ArrayBuffer> => {
    const trafs: Uint8Array[] = [];
    if (videoSamples.length > 0) {
      trafs.push(
        makeBox(
          "traf",
          buildTfhd(1),
          buildTfdt(videoBaseDecodeTime),
          buildVideoTrun(videoSamples, videoOffset),
        ),
      );
    }
    if (audioSamples.length > 0) {
      trafs.push(
        makeBox(
          "traf",
          buildTfhd(2),
          buildTfdt(audioBaseDecodeTime),
          buildAudioTrun(audioSamples, audioOffset),
        ),
      );
    }
    return makeBox("moof", mfhd, ...trafs);
  };

  const probeMoof = buildMoofWithOffsets(0, 0);
  const videoDataOffset = probeMoof.byteLength + 8;
  const audioDataOffset = videoDataOffset + videoPayloadBytes;
  const moof = buildMoofWithOffsets(videoDataOffset, audioDataOffset);

  const mdatParts: Uint8Array[] = [];
  for (const s of videoSamples) mdatParts.push(s.data);
  for (const s of audioSamples) mdatParts.push(s.data);
  const mdat = makeBox("mdat", ...mdatParts);

  return concatBytes([moof, mdat]);
}

/* --------------------- High-level segment stream muxer ------------------- */

export class Fmp4RemuxPipeline {
  private readonly demuxer = new MpegTsDemuxer();
  private sps: Uint8Array<ArrayBuffer> | null = null;
  private pps: Uint8Array<ArrayBuffer> | null = null;
  private spsInfo: SpsInfo | null = null;
  private audioConfig: AudioConfig | null = null;
  private initEmitted = false;
  private sequenceNumber = 1;
  private originDts90k: number | null = null;
  private videoDecodeCursor90k = 0;
  private audioDecodeCursor = 0;
  private lastVideoDuration = DEFAULT_VIDEO_FRAME_DURATION;

  get metadata(): { width: number; height: number; hasAudio: boolean } {
    return {
      width: this.spsInfo?.width ?? 1920,
      height: this.spsInfo?.height ?? 1080,
      hasAudio: this.audioConfig !== null,
    };
  }

  pushSegment(segmentBytes: Uint8Array): Uint8Array<ArrayBuffer>[] {
    const seg = this.demuxer.demuxSegment(segmentBytes);
    if (seg.sps) {
      this.sps = seg.sps;
      this.spsInfo = parseH264Sps(seg.sps);
    }
    if (seg.pps) {
      this.pps = seg.pps;
    }
    if (seg.audioConfig && !this.audioConfig) {
      this.audioConfig = seg.audioConfig;
    }

    const outChunks: Uint8Array<ArrayBuffer>[] = [];

    if (!this.initEmitted) {
      if (!this.sps || !this.pps || !this.spsInfo) {
        throw new UnsupportedClientRemuxError("missing H.264 SPS/PPS in initial segment");
      }
      if (seg.hasAudioStream && !this.audioConfig && seg.audioSamples.length > 0) {
        throw new UnsupportedClientRemuxError("missing ADTS AAC header in audio stream");
      }
      outChunks.push(buildInitSegment(this.sps, this.pps, this.spsInfo, this.audioConfig));
      this.initEmitted = true;

      // Anchor A/V timeline to earliest timestamp in segment 1
      const firstVideoDts = seg.videoSamples[0]?.dts90k ?? null;
      const firstAudioPts = seg.audioSamples[0]?.pts90k ?? null;
      if (firstVideoDts !== null && firstAudioPts !== null) {
        this.originDts90k = Math.min(firstVideoDts, firstAudioPts);
      } else {
        this.originDts90k = firstVideoDts ?? firstAudioPts ?? 0;
      }
      if (firstVideoDts !== null) {
        this.videoDecodeCursor90k = Math.max(0, firstVideoDts - this.originDts90k);
      }
      if (firstAudioPts !== null && this.audioConfig) {
        this.audioDecodeCursor = Math.max(
          0,
          Math.round(
            ((firstAudioPts - this.originDts90k) * this.audioConfig.sampleRate) / VIDEO_TIMESCALE,
          ),
        );
      }
    }

    // Build video fragment samples with accurate durations & signed CTS
    const fragVideo: FragmentVideoSample[] = [];
    const videoBaseDecodeTime = this.videoDecodeCursor90k;
    for (let i = 0; i < seg.videoSamples.length; i++) {
      const cur = seg.videoSamples[i];
      const next = seg.videoSamples[i + 1];
      let duration = this.lastVideoDuration;
      if (next) {
        const delta = next.dts90k - cur.dts90k;
        if (delta > 0 && delta < VIDEO_TIMESCALE * 2) {
          duration = Math.round(delta);
          this.lastVideoDuration = duration;
        }
      }
      const rawCts = Math.round(cur.pts90k - cur.dts90k);
      const cts = Math.max(-VIDEO_TIMESCALE * 10, Math.min(VIDEO_TIMESCALE * 10, rawCts));
      fragVideo.push({
        data: cur.data,
        duration,
        cts,
        isKeyframe: cur.isKeyframe,
      });
      this.videoDecodeCursor90k += duration;
    }

    // Build audio fragment samples (1024 samples per AAC frame)
    const fragAudio: FragmentAudioSample[] = [];
    const audioBaseDecodeTime = this.audioDecodeCursor;
    if (this.audioConfig) {
      for (const a of seg.audioSamples) {
        fragAudio.push({
          data: a.data,
          duration: 1024,
        });
        this.audioDecodeCursor += 1024;
      }
    }

    const fragment = buildMediaFragment(
      this.sequenceNumber++,
      fragVideo,
      videoBaseDecodeTime,
      fragAudio,
      audioBaseDecodeTime,
    );
    if (fragment) {
      outChunks.push(fragment);
    }

    return outChunks;
  }
}

/* --------------------- File System Access helper ------------------------- */

interface FilePickerWritable extends WritableStreamSink {
  write(chunk: Uint8Array<ArrayBuffer>): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

interface SaveFilePickerWindow {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
  }) => Promise<{ createWritable(): Promise<FilePickerWritable> }>;
}

export function supportsSaveFilePicker(): boolean {
  if (typeof window === "undefined") return false;
  return typeof (window as unknown as SaveFilePickerWindow).showSaveFilePicker === "function";
}

export async function openSaveFileSink(suggestedName: string): Promise<WritableStreamSink | null> {
  if (!supportsSaveFilePicker()) return null;
  const picker = (window as unknown as SaveFilePickerWindow).showSaveFilePicker;
  if (!picker) return null;
  const handle = await picker({
    suggestedName,
    types: [{ description: "MP4 Video", accept: { "video/mp4": [".mp4"] } }],
  });
  return handle.createWritable();
}

/* ------------------------- Main orchestrator ----------------------------- */

export async function remuxHlsToMp4(options: RemuxHlsOptions): Promise<RemuxHlsResult> {
  const {
    playlistUrl,
    estimatedBytes = null,
    signal,
    fetchImpl = fetch,
    writableSink,
    onProgress,
    prefetchCount = 2,
  } = options;

  throwIfAborted(signal);

  if (
    !writableSink &&
    typeof estimatedBytes === "number" &&
    Number.isFinite(estimatedBytes) &&
    estimatedBytes > CLIENT_REMUX_MAX_BLOB_BYTES
  ) {
    throw new UnsupportedClientRemuxError(
      `estimated size ${(estimatedBytes / (1024 * 1024)).toFixed(0)} MB exceeds in-memory Blob limit`,
    );
  }

  const playlistResp = await fetchImpl(playlistUrl, { signal });
  if (!playlistResp.ok) {
    throw new UnsupportedClientRemuxError(`playlist fetch failed (HTTP ${playlistResp.status})`);
  }
  const playlistText = await playlistResp.text();
  throwIfAborted(signal);

  const parsed = parseHlsMediaPlaylist(playlistText, playlistUrl);
  const totalSegments = parsed.segments.length;
  const pipeline = new Fmp4RemuxPipeline();
  const memoryChunks: Uint8Array<ArrayBuffer>[] = [];
  let bytesWritten = 0;

  const fetchSegment = async (url: string): Promise<Uint8Array<ArrayBuffer>> => {
    throwIfAborted(signal);
    const resp = await fetchImpl(url, { signal });
    if (!resp.ok) {
      throw new UnsupportedClientRemuxError(`segment fetch failed (HTTP ${resp.status})`);
    }
    const buf = await resp.arrayBuffer();
    throwIfAborted(signal);
    return new Uint8Array(buf);
  };

  // Bounded prefetch queue: keeps at most `windowSize` segments in flight while preserving order
  const windowSize = Math.max(1, Math.min(prefetchCount, 3));
  const inflight = new Map<number, Promise<Uint8Array<ArrayBuffer>>>();

  const enqueue = (idx: number) => {
    if (idx < totalSegments && !inflight.has(idx)) {
      inflight.set(idx, fetchSegment(parsed.segments[idx].url));
    }
  };

  for (let i = 0; i < Math.min(windowSize, totalSegments); i++) {
    enqueue(i);
  }

  onProgress?.({
    phase: "downloading",
    completedSegments: 0,
    totalSegments,
    bytesWritten: 0,
    percent: 0,
  });

  try {
    for (let i = 0; i < totalSegments; i++) {
      throwIfAborted(signal);
      enqueue(i + windowSize);
      const pending = inflight.get(i);
      inflight.delete(i);
      const segBytes = pending ? await pending : await fetchSegment(parsed.segments[i].url);
      throwIfAborted(signal);

      const mp4Chunks = pipeline.pushSegment(segBytes);
      for (const chunk of mp4Chunks) {
        bytesWritten += chunk.byteLength;
        if (!writableSink && bytesWritten > CLIENT_REMUX_MAX_BLOB_BYTES) {
          throw new UnsupportedClientRemuxError(
            "remuxed output exceeded 300 MB in-memory Blob limit",
          );
        }
        if (writableSink) {
          await writableSink.write(chunk);
        } else {
          memoryChunks.push(chunk);
        }
      }

      const completed = i + 1;
      const percent = Math.min(99, Math.round((completed / totalSegments) * 100));
      onProgress?.({
        phase: completed === totalSegments ? "remuxing" : "downloading",
        completedSegments: completed,
        totalSegments,
        bytesWritten,
        percent,
      });
    }

    if (writableSink) {
      await writableSink.close();
    }

    const meta = pipeline.metadata;
    onProgress?.({
      phase: "done",
      completedSegments: totalSegments,
      totalSegments,
      bytesWritten,
      percent: 100,
    });

    return {
      blob: writableSink ? null : new Blob(memoryChunks, { type: "video/mp4" }),
      bytesWritten,
      segmentCount: totalSegments,
      width: meta.width,
      height: meta.height,
      hasAudio: meta.hasAudio,
      streamedToDisk: Boolean(writableSink),
    };
  } catch (err) {
    // Prevent unhandled rejections from prefetched sibling requests
    for (const p of inflight.values()) {
      void p.catch(() => {});
    }
    inflight.clear();
    if (writableSink && writableSink.abort) {
      try {
        await writableSink.abort(err);
      } catch {
        // Ignore abort cleanup error
      }
    }
    throw err;
  }
}
