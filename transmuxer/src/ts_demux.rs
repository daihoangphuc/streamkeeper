//! Streaming 188-byte MPEG-TS demuxer for HLS `.ts` inputs, including exact
//! TikTok missing-PTS repair (`NOPTS -> prev_out_pts + frame_duration`) while
//! preserving B-frame `PTS != DTS` ordering.

use bytes::{Buf, BytesMut};

use crate::error::{Result, TransmuxError};
use crate::mpegts::{
    VideoCodec, STREAM_TYPE_AAC_ADTS, STREAM_TYPE_H264, STREAM_TYPE_HEVC, TS_PACKET_SIZE,
    TS_SYNC_BYTE,
};

const PTS_WRAP_90K: i64 = 1i64 << 33;
const ANNEX_B_START_CODE: [u8; 4] = [0x00, 0x00, 0x00, 0x01];
const H264_AUD: [u8; 6] = [0x00, 0x00, 0x00, 0x01, 0x09, 0xF0];
const HEVC_AUD: [u8; 7] = [0x00, 0x00, 0x00, 0x01, 0x46, 0x01, 0x50];
const MAX_PES_ASSEMBLY_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug)]
pub enum TsEvent<'a> {
    VideoFrame {
        codec: VideoCodec,
        annex_b: &'a [u8],
        pts_90k: i64,
        dts_90k: i64,
        is_keyframe: bool,
    },
    AudioFrame {
        adts: &'a [u8],
        pts_90k: i64,
    },
}

#[derive(Debug, Default)]
struct TimestampUnwrapper {
    ref_ts: Option<i64>,
}

impl TimestampUnwrapper {
    fn unwrap(&mut self, raw_33: u64) -> i64 {
        let raw = raw_33 as i64;
        let Some(reference) = self.ref_ts else {
            self.ref_ts = Some(raw);
            return raw;
        };
        let mut candidate = raw;
        let diff = candidate - reference;
        if diff < -(PTS_WRAP_90K / 2) {
            let wraps = ((reference - candidate) + (PTS_WRAP_90K / 2)) / PTS_WRAP_90K;
            candidate += wraps * PTS_WRAP_90K;
        } else if diff > (PTS_WRAP_90K / 2) {
            let wraps = ((candidate - reference) + (PTS_WRAP_90K / 2)) / PTS_WRAP_90K;
            candidate -= wraps * PTS_WRAP_90K;
        }
        if candidate > reference {
            self.ref_ts = Some(candidate);
        }
        candidate
    }

    fn reset(&mut self) {
        self.ref_ts = None;
    }
}

pub struct TsDemuxer {
    buf: BytesMut,
    pmt_pid: Option<u16>,
    video_pid: Option<u16>,
    audio_pid: Option<u16>,
    video_codec: Option<VideoCodec>,
    video_pes: Vec<u8>,
    audio_pes: Vec<u8>,
    ts_unwrapper: TimestampUnwrapper,
    // TikTok HLS missing-PTS repair state
    prev_video_out_pts: Option<i64>,
    prev_video_out_dts: Option<i64>,
    est_video_dur_90k: i64,
    prev_audio_pts: Option<i64>,
    // Cached parameter sets for injecting before keyframes if missing inline
    vps: Vec<Vec<u8>>,
    sps: Vec<Vec<u8>>,
    pps: Vec<Vec<u8>>,
    // Reusable scratch buffer for Annex-B normalization (eliminates per-frame allocs)
    annex_b_scratch: Vec<u8>,
}

impl Default for TsDemuxer {
    fn default() -> Self {
        Self::new()
    }
}

impl TsDemuxer {
    #[must_use]
    pub fn new() -> Self {
        Self {
            buf: BytesMut::with_capacity(64 * 1024),
            pmt_pid: None,
            video_pid: None,
            audio_pid: None,
            video_codec: None,
            video_pes: Vec::with_capacity(64 * 1024),
            audio_pes: Vec::with_capacity(8 * 1024),
            ts_unwrapper: TimestampUnwrapper::default(),
            prev_video_out_pts: None,
            prev_video_out_dts: None,
            est_video_dur_90k: 3000, // 30 fps default
            prev_audio_pts: None,
            vps: Vec::new(),
            sps: Vec::new(),
            pps: Vec::new(),
            annex_b_scratch: Vec::with_capacity(32 * 1024),
        }
    }

    #[must_use]
    pub const fn video_codec(&self) -> Option<VideoCodec> {
        self.video_codec
    }

    #[must_use]
    pub const fn has_audio(&self) -> bool {
        self.audio_pid.is_some()
    }

    /// Reset timestamp unwrapper on `#EXT-X-DISCONTINUITY`.
    pub fn reset_timeline(&mut self) {
        self.ts_unwrapper.reset();
        self.prev_video_out_pts = None;
        self.prev_video_out_dts = None;
        self.prev_audio_pts = None;
    }

    /// Push raw bytes from an HLS `.ts` segment.
    pub fn push_bytes<F>(&mut self, chunk: &[u8], mut on_event: F) -> Result<()>
    where
        F: FnMut(TsEvent<'_>) -> Result<()>,
    {
        self.buf.extend_from_slice(chunk);

        loop {
            // Sync to 0x47 byte boundary
            if let Some(pos) = find_sync_offset(&self.buf) {
                if pos > 0 {
                    self.buf.advance(pos);
                }
            } else {
                if self.buf.len() >= TS_PACKET_SIZE * 2 {
                    self.buf.clear();
                }
                break;
            }
            if self.buf.len() < TS_PACKET_SIZE {
                break;
            }

            let mut pkt = [0u8; TS_PACKET_SIZE];
            pkt.copy_from_slice(&self.buf[..TS_PACKET_SIZE]);
            self.buf.advance(TS_PACKET_SIZE);
            self.process_packet(&pkt, &mut on_event)?;
        }
        Ok(())
    }

    /// Flush any buffered video/audio PES at the end of a `.ts` segment.
    pub fn flush_segment<F>(&mut self, mut on_event: F) -> Result<()>
    where
        F: FnMut(TsEvent<'_>) -> Result<()>,
    {
        self.flush_video_pes(&mut on_event)?;
        self.flush_audio_pes(&mut on_event)?;
        self.buf.clear();
        Ok(())
    }

    fn process_packet<F>(&mut self, pkt: &[u8], on_event: &mut F) -> Result<()>
    where
        F: FnMut(TsEvent<'_>) -> Result<()>,
    {
        let pusi = (pkt[1] & 0x40) != 0;
        let pid = ((u16::from(pkt[1] & 0x1F)) << 8) | u16::from(pkt[2]);
        let afc = (pkt[3] >> 4) & 0x03;

        if (afc & 0x01) == 0 {
            return Ok(());
        }
        let payload_start = if (afc & 0x02) != 0 {
            5usize + usize::from(pkt[4])
        } else {
            4usize
        };
        if payload_start >= TS_PACKET_SIZE {
            return Ok(());
        }
        let payload = &pkt[payload_start..TS_PACKET_SIZE];

        if pid == 0x0000 {
            self.parse_pat(payload, pusi);
        } else if Some(pid) == self.pmt_pid {
            self.parse_pmt(payload, pusi)?;
        } else if Some(pid) == self.video_pid {
            if pusi {
                self.flush_video_pes(on_event)?;
            }
            if self.video_pes.len() + payload.len() <= MAX_PES_ASSEMBLY_BYTES {
                self.video_pes.extend_from_slice(payload);
            }
        } else if Some(pid) == self.audio_pid {
            if pusi {
                self.flush_audio_pes(on_event)?;
            }
            if self.audio_pes.len() + payload.len() <= MAX_PES_ASSEMBLY_BYTES {
                self.audio_pes.extend_from_slice(payload);
            }
        }
        Ok(())
    }

    fn parse_pat(&mut self, payload: &[u8], pusi: bool) {
        let mut start = 0usize;
        if pusi {
            if payload.is_empty() {
                return;
            }
            start = 1 + usize::from(payload[0]);
        }
        if start + 8 > payload.len() || payload[start] != 0x00 {
            return;
        }
        let sec_len = ((usize::from(payload[start + 1] & 0x0F)) << 8) | usize::from(payload[start + 2]);
        let end = payload.len().min(start + 3 + sec_len.saturating_sub(4));
        let mut pos = start + 8;
        while pos + 4 <= end {
            let prog_num = ((u16::from(payload[pos])) << 8) | u16::from(payload[pos + 1]);
            let pid = ((u16::from(payload[pos + 2] & 0x1F)) << 8) | u16::from(payload[pos + 3]);
            if prog_num != 0 {
                self.pmt_pid = Some(pid);
                return;
            }
            pos += 4;
        }
    }

    fn parse_pmt(&mut self, payload: &[u8], pusi: bool) -> Result<()> {
        let mut start = 0usize;
        if pusi {
            if payload.is_empty() {
                return Ok(());
            }
            start = 1 + usize::from(payload[0]);
        }
        if start + 12 > payload.len() || payload[start] != 0x02 {
            return Ok(());
        }
        let sec_len = ((usize::from(payload[start + 1] & 0x0F)) << 8) | usize::from(payload[start + 2]);
        let prog_info_len =
            ((usize::from(payload[start + 10] & 0x0F)) << 8) | usize::from(payload[start + 11]);
        let end = payload.len().min(start + 3 + sec_len.saturating_sub(4));

        let mut pos = start + 12 + prog_info_len;
        while pos + 5 <= end {
            let stype = payload[pos];
            let elem_pid = ((u16::from(payload[pos + 1] & 0x1F)) << 8) | u16::from(payload[pos + 2]);
            let es_info_len =
                ((usize::from(payload[pos + 3] & 0x0F)) << 8) | usize::from(payload[pos + 4]);
            pos += 5 + es_info_len;

            match stype {
                STREAM_TYPE_H264 => {
                    self.video_pid = Some(elem_pid);
                    self.video_codec = Some(VideoCodec::H264);
                }
                STREAM_TYPE_HEVC => {
                    self.video_pid = Some(elem_pid);
                    self.video_codec = Some(VideoCodec::Hevc);
                }
                STREAM_TYPE_AAC_ADTS => {
                    self.audio_pid = Some(elem_pid);
                }
                0x01 | 0x02 | 0x10 | 0x03 | 0x04 | 0x11 | 0x81 | 0x87 => {
                    return Err(TransmuxError::Unsupported(format!(
                        "unsupported MPEG-TS elementary stream_type 0x{stype:02x}"
                    )));
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn flush_video_pes<F>(&mut self, on_event: &mut F) -> Result<()>
    where
        F: FnMut(TsEvent<'_>) -> Result<()>,
    {
        if self.video_pes.is_empty() {
            return Ok(());
        }
        // Temporarily detach `video_pes` to satisfy the borrow checker while keeping
        // its heap allocation alive across frames (restored below before returning).
        let mut pes = std::mem::take(&mut self.video_pes);
        let result = (|| -> Result<()> {
            let Some(codec) = self.video_codec else {
                return Ok(());
            };
            let Some(parsed) = parse_pes(&pes) else {
                return Ok(());
            };
            if parsed.payload.is_empty() {
                return Ok(());
            }

            // Exact TikTok HLS missing-PTS repair:
            // Touch a packet ONLY when PTS is absent (`None`), deriving it from
            // `prev_video_out_pts + est_video_dur_90k` so B-frame PTS != DTS ordering
            // on all valid packets stays 100% intact.
            let (pts_90k, dts_90k) = match (parsed.pts_33, parsed.dts_33) {
                (Some(raw_pts), Some(raw_dts)) => {
                    let dts = self.ts_unwrapper.unwrap(raw_dts);
                    let pts = self.ts_unwrapper.unwrap(raw_pts);
                    if let Some(prev_dts) = self.prev_video_out_dts {
                        let delta = dts - prev_dts;
                        if (1000..=18_000).contains(&delta) {
                            self.est_video_dur_90k = delta;
                        }
                    }
                    (pts, dts)
                }
                (Some(raw_pts), None) => {
                    let pts = self.ts_unwrapper.unwrap(raw_pts);
                    if let Some(prev_pts) = self.prev_video_out_pts {
                        let delta = pts - prev_pts;
                        if (1000..=18_000).contains(&delta) {
                            self.est_video_dur_90k = delta;
                        }
                    }
                    (pts, pts)
                }
                (None, _) => {
                    let Some(prev_pts) = self.prev_video_out_pts else {
                        // Cannot synthesize before any anchor timestamp exists.
                        return Ok(());
                    };
                    let prev_dts = self.prev_video_out_dts.unwrap_or(prev_pts);
                    let repaired_pts = prev_pts + self.est_video_dur_90k;
                    let repaired_dts = (prev_dts + self.est_video_dur_90k).min(repaired_pts);
                    (repaired_pts, repaired_dts)
                }
            };

            self.prev_video_out_pts = Some(pts_90k);
            self.prev_video_out_dts = Some(dts_90k);

            let (use_scratch, is_keyframe) = self.normalize_annex_b(codec, parsed.payload);
            let annex_b: &[u8] = if use_scratch {
                &self.annex_b_scratch
            } else {
                parsed.payload
            };
            if annex_b.is_empty() {
                return Ok(());
            }

            on_event(TsEvent::VideoFrame {
                codec,
                annex_b,
                pts_90k,
                dts_90k,
                is_keyframe,
            })
        })();

        pes.clear();
        if pes.capacity() <= 512 * 1024 {
            self.video_pes = pes;
        }
        result
    }

    fn flush_audio_pes<F>(&mut self, on_event: &mut F) -> Result<()>
    where
        F: FnMut(TsEvent<'_>) -> Result<()>,
    {
        if self.audio_pes.is_empty() {
            return Ok(());
        }
        let mut pes = std::mem::take(&mut self.audio_pes);
        let result = (|| -> Result<()> {
            let Some(parsed) = parse_pes(&pes) else {
                return Ok(());
            };
            if parsed.payload.is_empty() {
                return Ok(());
            }
            let pts_90k = match parsed.pts_33 {
                Some(raw_pts) => self.ts_unwrapper.unwrap(raw_pts),
                None => match self.prev_audio_pts {
                    Some(prev) => prev + 1920, // ~21.3ms (1024 samples @ 48kHz)
                    None => return Ok(()),
                },
            };
            self.prev_audio_pts = Some(pts_90k);

            on_event(TsEvent::AudioFrame {
                adts: parsed.payload,
                pts_90k,
            })
        })();

        pes.clear();
        if pes.capacity() <= 128 * 1024 {
            self.audio_pes = pes;
        }
        result
    }

    /// Normalize Annex-B NALUs into `self.annex_b_scratch` only when AUD or
    /// keyframe parameter sets need injection; returns `(use_scratch, is_keyframe)`.
    fn normalize_annex_b(&mut self, codec: VideoCodec, payload: &[u8]) -> (bool, bool) {
        let nals = split_annex_b_nals(payload);
        if nals.is_empty() {
            self.annex_b_scratch.clear();
            return (true, false);
        }
        let mut has_aud = false;
        let mut has_vps = false;
        let mut has_sps = false;
        let mut has_pps = false;
        let mut is_keyframe = false;

        for &nal in &nals {
            if nal.is_empty() {
                continue;
            }
            match codec {
                VideoCodec::H264 => match nal[0] & 0x1F {
                    9 => has_aud = true,
                    7 => {
                        has_sps = true;
                        self.sps.clear();
                        self.sps.push(nal.to_vec());
                    }
                    8 => {
                        has_pps = true;
                        self.pps.clear();
                        self.pps.push(nal.to_vec());
                    }
                    5 => is_keyframe = true,
                    _ => {}
                },
                VideoCodec::Hevc => {
                    if nal.len() < 2 {
                        continue;
                    }
                    match (nal[0] >> 1) & 0x3F {
                        35 => has_aud = true,
                        32 => {
                            has_vps = true;
                            self.vps.clear();
                            self.vps.push(nal.to_vec());
                        }
                        33 => {
                            has_sps = true;
                            self.sps.clear();
                            self.sps.push(nal.to_vec());
                        }
                        34 => {
                            has_pps = true;
                            self.pps.clear();
                            self.pps.push(nal.to_vec());
                        }
                        16..=21 => is_keyframe = true,
                        _ => {}
                    }
                }
            }
        }

        // Fast path: if already has AUD and (not keyframe OR already has inline SPS/PPS), reuse verbatim.
        let need_params = is_keyframe
            && match codec {
                VideoCodec::H264 => (!has_sps && !self.sps.is_empty()) || (!has_pps && !self.pps.is_empty()),
                VideoCodec::Hevc => {
                    (!has_vps && !self.vps.is_empty())
                        || (!has_sps && !self.sps.is_empty())
                        || (!has_pps && !self.pps.is_empty())
                }
            };

        if has_aud && !need_params {
            return (false, is_keyframe);
        }

        self.annex_b_scratch.clear();
        if !has_aud {
            match codec {
                VideoCodec::H264 => self.annex_b_scratch.extend_from_slice(&H264_AUD),
                VideoCodec::Hevc => self.annex_b_scratch.extend_from_slice(&HEVC_AUD),
            }
        }
        if is_keyframe {
            if matches!(codec, VideoCodec::Hevc) && !has_vps {
                for v in &self.vps {
                    self.annex_b_scratch.extend_from_slice(&ANNEX_B_START_CODE);
                    self.annex_b_scratch.extend_from_slice(v);
                }
            }
            if !has_sps {
                for s in &self.sps {
                    self.annex_b_scratch.extend_from_slice(&ANNEX_B_START_CODE);
                    self.annex_b_scratch.extend_from_slice(s);
                }
            }
            if !has_pps {
                for p in &self.pps {
                    self.annex_b_scratch.extend_from_slice(&ANNEX_B_START_CODE);
                    self.annex_b_scratch.extend_from_slice(p);
                }
            }
        }
        for nal in nals {
            self.annex_b_scratch.extend_from_slice(&ANNEX_B_START_CODE);
            self.annex_b_scratch.extend_from_slice(nal);
        }
        (true, is_keyframe)
    }
}

struct ParsedPes<'a> {
    payload: &'a [u8],
    pts_33: Option<u64>,
    dts_33: Option<u64>,
}

fn parse_pes(pes: &[u8]) -> Option<ParsedPes<'_>> {
    if pes.len() < 9 || pes[0] != 0x00 || pes[1] != 0x00 || pes[2] != 0x01 {
        return None;
    }
    let pts_dts_flags = (pes[7] >> 6) & 0x03;
    let hdr_len = usize::from(pes[8]);
    let payload_start = 9 + hdr_len;
    if payload_start > pes.len() {
        return None;
    }

    let (pts_33, dts_33) = match pts_dts_flags {
        0x02 if pes.len() >= 14 => (Some(parse_ts33(&pes[9..14])), None),
        0x03 if pes.len() >= 19 => (
            Some(parse_ts33(&pes[9..14])),
            Some(parse_ts33(&pes[14..19])),
        ),
        _ => (None, None),
    };

    Some(ParsedPes {
        payload: &pes[payload_start..],
        pts_33,
        dts_33,
    })
}

fn parse_ts33(b: &[u8]) -> u64 {
    let b0 = u64::from(b[0] & 0x0E) << 29;
    let b1 = u64::from(b[1]) << 22;
    let b2 = u64::from(b[2] & 0xFE) << 14;
    let b3 = u64::from(b[3]) << 7;
    let b4 = u64::from(b[4] & 0xFE) >> 1;
    b0 | b1 | b2 | b3 | b4
}

fn find_sync_offset(data: &[u8]) -> Option<usize> {
    if data.len() < TS_PACKET_SIZE {
        return None;
    }
    let max_scan = (data.len() - TS_PACKET_SIZE).min(TS_PACKET_SIZE * 2);
    for i in 0..=max_scan {
        if data[i] != TS_SYNC_BYTE {
            continue;
        }
        let next_ok = i + TS_PACKET_SIZE >= data.len() || data[i + TS_PACKET_SIZE] == TS_SYNC_BYTE;
        let next2_ok =
            i + TS_PACKET_SIZE * 2 >= data.len() || data[i + TS_PACKET_SIZE * 2] == TS_SYNC_BYTE;
        if next_ok && next2_ok {
            return Some(i);
        }
    }
    None
}

fn split_annex_b_nals(data: &[u8]) -> Vec<&[u8]> {
    let mut nals = Vec::with_capacity(6);
    let len = data.len();
    let mut i = 0usize;
    let mut nal_start: Option<usize> = None;

    while i < len {
        if i + 2 < len
            && data[i] == 0x00
            && data[i + 1] == 0x00
            && (data[i + 2] == 0x01 || (i + 3 < len && data[i + 2] == 0x00 && data[i + 3] == 0x01))
        {
            let sc_len = if data[i + 2] == 0x01 { 3 } else { 4 };
            if let Some(start) = nal_start {
                if i > start {
                    nals.push(&data[start..i]);
                }
            }
            i += sc_len;
            nal_start = Some(i);
        } else {
            i += 1;
        }
    }
    if let Some(start) = nal_start {
        if start < len {
            nals.push(&data[start..len]);
        }
    }
    nals
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mpegts::{MpegTsMuxer, PID_VIDEO};

    #[test]
    fn tiktok_missing_pts_packet_is_repaired_without_flattening_bframes() {
        let mut mux = MpegTsMuxer::new();
        mux.set_video_codec(VideoCodec::H264);

        let mut ts_bytes = Vec::new();
        mux.write_pat_pmt(&mut ts_bytes).expect("pat/pmt");

        // Frame 0: IDR with PTS=132000, DTS=126000 (B-frame reordering offset = 6000)
        let idr = [0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x1F, 0x00, 0x00, 0x00, 0x01, 0x68, 0xEE, 0x00, 0x00, 0x00, 0x01, 0x65, 0x88];
        mux.write_video_pes(&mut ts_bytes, &idr, 132_000, 126_000, true)
            .expect("idr");

        // Frame 1: Craft a raw TS packet with PES pts_dts_flags = 0 (missing PTS/DTS, TikTok HLS bug!)
        let mut nopts_pkt = [0xFFu8; TS_PACKET_SIZE];
        nopts_pkt[0] = TS_SYNC_BYTE;
        nopts_pkt[1] = 0x40 | ((PID_VIDEO >> 8) as u8);
        nopts_pkt[2] = (PID_VIDEO & 0xFF) as u8;
        let pes_body = [
            0x00, 0x00, 0x01, 0xE0, 0x00, 0x00, 0x84, 0x00, 0x00, // pts_dts_flags = 0!
            0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x11,
        ];
        let stuffing = (TS_PACKET_SIZE - 4) - pes_body.len();
        nopts_pkt[3] = 0x32; // afc=3, cc=2
        nopts_pkt[4] = (stuffing - 1) as u8;
        nopts_pkt[5] = 0x00;
        nopts_pkt[4 + stuffing..].copy_from_slice(&pes_body);
        ts_bytes.extend_from_slice(&nopts_pkt);

        // Frame 2: Normal B-frame with PTS=138000, DTS=132000
        let pframe = [0x00, 0x00, 0x00, 0x01, 0x41, 0x9A, 0x22];
        mux.write_video_pes(&mut ts_bytes, &pframe, 138_000, 132_000, false)
            .expect("frame 2");

        let mut demux = TsDemuxer::new();
        let mut frames: Vec<(i64, i64, bool)> = Vec::new();
        demux
            .push_bytes(&ts_bytes, |ev| {
                if let TsEvent::VideoFrame {
                    pts_90k,
                    dts_90k,
                    is_keyframe,
                    ..
                } = ev
                {
                    frames.push((pts_90k, dts_90k, is_keyframe));
                }
                Ok(())
            })
            .expect("push");
        demux
            .flush_segment(|ev| {
                if let TsEvent::VideoFrame {
                    pts_90k,
                    dts_90k,
                    is_keyframe,
                    ..
                } = ev
                {
                    frames.push((pts_90k, dts_90k, is_keyframe));
                }
                Ok(())
            })
            .expect("flush");

        assert_eq!(frames.len(), 3);
        let (p0, d0, k0) = frames[0];
        let (p1, d1, _) = frames[1];
        let (p2, d2, _) = frames[2];
        assert!(k0);
        assert_eq!((p0, d0), (132_000, 126_000)); // B-frame PTS != DTS preserved!
        assert_eq!(p1, 135_000); // Repaired: 132000 + 3000
        assert_eq!(d1, 129_000); // Repaired DTS: 126000 + 3000
        assert_eq!((p2, d2), (138_000, 132_000)); // B-frame PTS != DTS preserved!
    }
}
