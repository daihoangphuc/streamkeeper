//! Keyframe-aligned HLS segmenter with atomic `.ts.tmp` -> `seg_NNNNN.ts`
//! rotation and `append_list` `index.m3u8` updates matching StreamKeeper's contract.

use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::PathBuf;

use crate::error::Result;
use crate::mpegts::{MpegTsMuxer, VideoCodec, INITIAL_PTS_OFFSET_90K};
use crate::sps::{extract_annex_b_dimensions, StreamMetadata};

const PLAYLIST_NAME: &str = "index.m3u8";
const STREAM_META_NAME: &str = "stream_meta.json";
const WRITER_BUF_BYTES: usize = 64 * 1024;
/// Matches `packages/core/hls.py::MIN_VALID_SEGMENT_BYTES`.
const MIN_VALID_SEGMENT_BYTES: usize = 1880;
/// Soft ceiling (15 MiB) to rotate early on the next keyframe so high-bitrate
/// streams stay safely under Telegram's 18/20 MB single-object ceiling.
const SOFT_MAX_SEGMENT_BYTES: usize = 15 * 1024 * 1024;
/// Upper bound for a sane continuous timestamp delta (60 seconds in 90 kHz ticks).
const MAX_SANE_DELTA_90K: i64 = 60 * 90_000;

#[derive(Debug, Clone)]
pub struct SegmenterConfig {
    pub out_dir: PathBuf,
    pub start_number: u32,
    pub discontinuity_on_first: bool,
    pub segment_seconds: f64,
    pub soft_max_segment_bytes: usize,
}

impl SegmenterConfig {
    #[must_use]
    pub fn new(out_dir: PathBuf, start_number: u32, discontinuity_on_first: bool, segment_seconds: u32) -> Self {
        Self {
            out_dir,
            start_number,
            discontinuity_on_first,
            segment_seconds: f64::from(segment_seconds.max(1)),
            soft_max_segment_bytes: SOFT_MAX_SEGMENT_BYTES,
        }
    }
}

struct OpenSegment {
    index: u32,
    tmp_path: PathBuf,
    final_path: PathBuf,
    final_name: String,
    writer: BufWriter<File>,
    bytes_written: usize,
    start_dts_90k: i64,
    last_dts_90k: i64,
    last_frame_dur_90k: i64,
    has_video_keyframe: bool,
    frame_count: u64,
    discontinuity_before: bool,
}

struct PlaylistState {
    path: PathBuf,
    header_lines: Vec<String>,
    body_buf: String,
    last_body_was_discontinuity: bool,
    seen_any_segment: bool,
    target_duration: u32,
}

impl PlaylistState {
    fn load(path: PathBuf, min_target_duration: u32) -> Result<Self> {
        let mut header_lines = Vec::new();
        let mut body_buf = String::with_capacity(1024);
        let mut seen_any_segment = false;
        let mut last_body_was_discontinuity = false;
        let mut target_duration = min_target_duration.max(1);

        if path.exists() {
            let existing = fs::read_to_string(&path)?;
            for raw in existing.lines() {
                let line = raw.trim();
                if line.is_empty() || line == "#EXT-X-ENDLIST" {
                    continue;
                }
                if let Some(rest) = line.strip_prefix("#EXT-X-TARGETDURATION:") {
                    if let Ok(parsed) = rest.trim().parse::<u32>() {
                        target_duration = target_duration.max(parsed);
                    }
                    continue;
                }
                if !seen_any_segment
                    && (line == "#EXTM3U"
                        || line.starts_with("#EXT-X-VERSION:")
                        || line.starts_with("#EXT-X-MEDIA-SEQUENCE:")
                        || line == "#EXT-X-INDEPENDENT-SEGMENTS"
                        || line.starts_with("#EXT-X-PLAYLIST-TYPE:"))
                {
                    if !line.starts_with("#EXT-X-PLAYLIST-TYPE:") {
                        header_lines.push(line.to_owned());
                    }
                    continue;
                }
                seen_any_segment = true;
                last_body_was_discontinuity = line == "#EXT-X-DISCONTINUITY";
                body_buf.push_str(line);
                body_buf.push('\n');
            }
        }

        Ok(Self {
            path,
            header_lines,
            body_buf,
            last_body_was_discontinuity,
            seen_any_segment,
            target_duration,
        })
    }

    /// Atomically append a segment entry to `index.m3u8` without re-reading or
    /// re-parsing the existing playlist from disk on every rotation.
    fn append_entry(&mut self, seg_name: &str, duration_sec: f64, discontinuity: bool) -> Result<()> {
        let seg_target = duration_sec.ceil().max(1.0) as u32;
        self.target_duration = self.target_duration.max(seg_target);

        if discontinuity && self.seen_any_segment && !self.last_body_was_discontinuity {
            self.body_buf.push_str("#EXT-X-DISCONTINUITY\n");
        }
        let _ = writeln!(self.body_buf, "#EXTINF:{duration_sec:.6},");
        self.body_buf.push_str(seg_name);
        self.body_buf.push('\n');
        self.seen_any_segment = true;
        self.last_body_was_discontinuity = false;

        let mut header = String::with_capacity(256);
        if self.header_lines.is_empty() {
            header.push_str("#EXTM3U\n");
            header.push_str("#EXT-X-VERSION:3\n");
            let _ = writeln!(header, "#EXT-X-TARGETDURATION:{}", self.target_duration);
            header.push_str("#EXT-X-MEDIA-SEQUENCE:0\n");
            header.push_str("#EXT-X-INDEPENDENT-SEGMENTS\n");
        } else {
            let mut wrote_td = false;
            let mut has_indep = false;
            for h in &self.header_lines {
                if h == "#EXT-X-INDEPENDENT-SEGMENTS" {
                    has_indep = true;
                }
                header.push_str(h);
                header.push('\n');
                if h.starts_with("#EXT-X-VERSION:") && !wrote_td {
                    let _ = writeln!(header, "#EXT-X-TARGETDURATION:{}", self.target_duration);
                    wrote_td = true;
                }
            }
            if !wrote_td {
                let _ = writeln!(header, "#EXT-X-TARGETDURATION:{}", self.target_duration);
            }
            if !has_indep {
                header.push_str("#EXT-X-INDEPENDENT-SEGMENTS\n");
            }
        }

        let tmp_playlist = self.path.with_extension("m3u8.tmp");
        {
            let mut f = File::create(&tmp_playlist)?;
            f.write_all(header.as_bytes())?;
            f.write_all(self.body_buf.as_bytes())?;
            f.flush()?;
        }
        fs::rename(&tmp_playlist, &self.path)?;
        Ok(())
    }
}

pub struct HlsSegmenter {
    cfg: SegmenterConfig,
    muxer: MpegTsMuxer,
    playlist: PlaylistState,
    next_index: u32,
    pending_discontinuity: bool,
    segments_written: u32,
    current: Option<OpenSegment>,
    /// Timestamp rebase offset so the first valid media timestamp starts cleanly
    /// at `INITIAL_PTS_OFFSET_90K` (1.4s) without negative values or huge jumps.
    ts_base_offset_90k: Option<i64>,
    last_in_video_dts_90k: Option<i64>,
    last_video_frame_dur_90k: i64,
    audio_only_elapsed_90k: i64,
    first_audio_in_dts_90k: Option<i64>,
    resolution: Option<(u32, u32)>,
    persisted_meta: StreamMetadata,
}

impl HlsSegmenter {
    pub fn new(cfg: SegmenterConfig) -> Result<Self> {
        fs::create_dir_all(&cfg.out_dir)?;
        let start = cfg.start_number;
        let discont = cfg.discontinuity_on_first;
        let playlist = PlaylistState::load(
            cfg.out_dir.join(PLAYLIST_NAME),
            cfg.segment_seconds.ceil() as u32,
        )?;
        Ok(Self {
            cfg,
            muxer: MpegTsMuxer::new(),
            playlist,
            next_index: start,
            pending_discontinuity: discont,
            segments_written: 0,
            current: None,
            ts_base_offset_90k: None,
            last_in_video_dts_90k: None,
            last_video_frame_dur_90k: 3000, // 30 fps default
            audio_only_elapsed_90k: 0,
            first_audio_in_dts_90k: None,
            resolution: None,
            persisted_meta: StreamMetadata::default(),
        })
    }

    #[must_use]
    pub const fn segments_written(&self) -> u32 {
        self.segments_written
    }

    #[must_use]
    pub const fn video_codec(&self) -> Option<VideoCodec> {
        self.muxer.video_codec()
    }

    #[must_use]
    pub fn metadata(&self) -> StreamMetadata {
        StreamMetadata {
            resolution: self.resolution.map(|(w, h)| format!("{w}x{h}")),
            video_codec: self.muxer.video_codec().map(|c| c.as_str().to_owned()),
            audio_codec: self.muxer.has_audio().then(|| "aac".to_owned()),
        }
    }

    pub fn configure_resolution(&mut self, width: u32, height: u32) {
        if (16..=16_384).contains(&width) && (16..=16_384).contains(&height) {
            self.resolution = Some((width, height));
            if self.segments_written > 0 {
                self.persist_metadata_if_changed();
            }
        }
    }

    fn persist_metadata_if_changed(&mut self) {
        let meta = self.metadata();
        if meta.is_empty() || meta == self.persisted_meta {
            return;
        }
        let Ok(payload) = serde_json::to_vec(&meta) else {
            return;
        };
        let tmp_path = self.cfg.out_dir.join("stream_meta.json.tmp");
        let final_path = self.cfg.out_dir.join(STREAM_META_NAME);
        if fs::write(&tmp_path, payload).is_ok() && fs::rename(&tmp_path, &final_path).is_ok() {
            self.persisted_meta = meta;
        }
    }

    pub fn configure_video(&mut self, codec: VideoCodec) -> Result<()> {
        let changed = self.muxer.set_video_codec(codec);
        if changed {
            if let Some(seg) = self.current.as_mut() {
                seg.bytes_written += self.muxer.write_pat_pmt(&mut seg.writer)?;
            }
        }
        Ok(())
    }

    pub fn configure_audio(&mut self) -> Result<()> {
        let changed = self.muxer.set_has_audio(true);
        if changed {
            if let Some(seg) = self.current.as_mut() {
                seg.bytes_written += self.muxer.write_pat_pmt(&mut seg.writer)?;
            }
        }
        Ok(())
    }

    /// Explicitly mark a timeline discontinuity (e.g. `#EXT-X-DISCONTINUITY` from upstream HLS
    /// or after an FLV reconnect). Closes the current segment if non-empty.
    pub fn mark_discontinuity(&mut self) -> Result<()> {
        if self.current.is_some() {
            self.finalize_current(None)?;
        }
        self.ts_base_offset_90k = None;
        self.last_in_video_dts_90k = None;
        if self.segments_written > 0 || self.cfg.start_number > 0 {
            self.pending_discontinuity = true;
        }
        Ok(())
    }

    fn map_timestamps(&mut self, raw_pts_90k: i64, raw_dts_90k: i64) -> (i64, i64) {
        let base = *self
            .ts_base_offset_90k
            .get_or_insert(INITIAL_PTS_OFFSET_90K - raw_dts_90k);
        let dts = raw_dts_90k + base;
        let pts = (raw_pts_90k + base).max(dts);
        (pts, dts)
    }

    /// Push a decoded-metadata / Annex-B video access unit.
    pub fn push_video(
        &mut self,
        codec: VideoCodec,
        annex_b: &[u8],
        raw_pts_90k: i64,
        raw_dts_90k: i64,
        is_keyframe: bool,
    ) -> Result<()> {
        if annex_b.is_empty() {
            return Ok(());
        }
        self.configure_video(codec)?;
        if self.resolution.is_none() {
            if let Some((w, h)) = extract_annex_b_dimensions(codec, annex_b) {
                self.resolution = Some((w, h));
            }
        }

        // Detect massive upstream timestamp jumps (>60s forward or >10s backward)
        // and split cleanly with a discontinuity instead of emitting a corrupt multi-hour #EXTINF.
        if let Some(prev_in) = self.last_in_video_dts_90k {
            let delta = raw_dts_90k - prev_in;
            if !(-10 * 90_000..=MAX_SANE_DELTA_90K).contains(&delta) {
                self.mark_discontinuity()?;
            } else if delta > 0 && delta <= 90_000 {
                self.last_video_frame_dur_90k = delta;
            }
        }
        self.last_in_video_dts_90k = Some(raw_dts_90k);

        let (pts_90k, dts_90k) = self.map_timestamps(raw_pts_90k, raw_dts_90k);

        // Wait for the first keyframe before starting the very first segment so every
        // segment is guaranteed independent (`#EXT-X-INDEPENDENT-SEGMENTS`).
        if self.current.is_none() {
            if !is_keyframe {
                return Ok(());
            }
            self.open_new_segment(dts_90k, true)?;
        } else if is_keyframe {
            let should_rotate = {
                let seg = self.current.as_ref().expect("checked is_some");
                let elapsed_sec = (dts_90k - seg.start_dts_90k) as f64 / 90_000.0;
                // Allow a 0.25s tolerance so a 2.0s GOP with target 2s cuts on-beat
                // instead of doubling to 4s.
                let hit_duration = elapsed_sec >= (self.cfg.segment_seconds - 0.25).max(0.5);
                let hit_size = seg.bytes_written >= self.cfg.soft_max_segment_bytes;
                seg.frame_count > 0 && (hit_duration || hit_size)
            };
            if should_rotate {
                self.finalize_current(Some(dts_90k))?;
                self.open_new_segment(dts_90k, true)?;
            } else if let Some(seg) = self.current.as_mut() {
                // Re-emit PAT+PMT before intra-segment keyframes for fast player seek.
                seg.bytes_written += self.muxer.write_pat_pmt(&mut seg.writer)?;
            }
        }

        if let Some(seg) = self.current.as_mut() {
            seg.bytes_written += self
                .muxer
                .write_video_pes(&mut seg.writer, annex_b, pts_90k, dts_90k, is_keyframe)?;
            if dts_90k > seg.last_dts_90k {
                seg.last_dts_90k = dts_90k;
            }
            seg.last_frame_dur_90k = self.last_video_frame_dur_90k;
            seg.frame_count += 1;
            if is_keyframe {
                seg.has_video_keyframe = true;
            }
        }
        Ok(())
    }

    /// Push an AAC ADTS audio frame (or concatenated ADTS frames).
    pub fn push_audio(&mut self, adts_payload: &[u8], raw_pts_90k: i64) -> Result<()> {
        if adts_payload.is_empty() {
            return Ok(());
        }
        self.configure_audio()?;

        if self.current.is_none() {
            // If video exists, wait for the opening video keyframe before writing audio
            // so the first segment never starts with orphaned audio before the IDR.
            if self.muxer.video_codec().is_some() {
                return Ok(());
            }
            // Audio-only stream fallback: wait up to 2s to make sure no video track appears.
            let first = *self.first_audio_in_dts_90k.get_or_insert(raw_pts_90k);
            self.audio_only_elapsed_90k = (raw_pts_90k - first).max(0);
            if self.audio_only_elapsed_90k < 180_000 {
                return Ok(());
            }
            let (_, dts_90k) = self.map_timestamps(raw_pts_90k, raw_pts_90k);
            self.open_new_segment(dts_90k, false)?;
        }

        let (pts_90k, _) = self.map_timestamps(raw_pts_90k, raw_pts_90k);

        // Rotate audio-only segments by duration.
        if self.muxer.video_codec().is_none() {
            let should_rotate = self.current.as_ref().is_some_and(|seg| {
                let elapsed_sec = (pts_90k - seg.start_dts_90k) as f64 / 90_000.0;
                elapsed_sec >= self.cfg.segment_seconds
            });
            if should_rotate {
                self.finalize_current(Some(pts_90k))?;
                self.open_new_segment(pts_90k, false)?;
            }
        }

        if let Some(seg) = self.current.as_mut() {
            seg.bytes_written += self
                .muxer
                .write_audio_pes(&mut seg.writer, adts_payload, pts_90k)?;
            if self.muxer.video_codec().is_none() && pts_90k > seg.last_dts_90k {
                seg.last_dts_90k = pts_90k;
                seg.frame_count += 1;
            }
        }
        Ok(())
    }

    /// Gracefully flush and finalize the in-flight segment (on EOF or Stop signal).
    pub fn finish(&mut self) -> Result<u32> {
        if self.current.is_some() {
            self.finalize_current(None)?;
        }
        self.persist_metadata_if_changed();
        Ok(self.segments_written)
    }

    fn open_new_segment(&mut self, start_dts_90k: i64, has_video_keyframe: bool) -> Result<()> {
        let index = self.next_index;
        let final_name = format!("seg_{index:05}.ts");
        let tmp_name = format!("{final_name}.tmp");
        let tmp_path = self.cfg.out_dir.join(tmp_name);
        let final_path = self.cfg.out_dir.join(&final_name);

        let file = File::create(&tmp_path)?;
        let mut writer = BufWriter::with_capacity(WRITER_BUF_BYTES, file);
        self.muxer.on_new_segment();
        let header_bytes = self.muxer.write_pat_pmt(&mut writer)?;

        let discont = self.pending_discontinuity;
        self.pending_discontinuity = false;

        self.current = Some(OpenSegment {
            index,
            tmp_path,
            final_path,
            final_name,
            writer,
            bytes_written: header_bytes,
            start_dts_90k,
            last_dts_90k: start_dts_90k,
            last_frame_dur_90k: self.last_video_frame_dur_90k,
            has_video_keyframe,
            frame_count: 0,
            discontinuity_before: discont,
        });
        Ok(())
    }

    fn finalize_current(&mut self, next_start_dts_90k: Option<i64>) -> Result<()> {
        let Some(mut seg) = self.current.take() else {
            return Ok(());
        };
        seg.writer.flush()?;
        drop(seg.writer);

        let raw_dur_90k = match next_start_dts_90k {
            Some(next_dts) if next_dts > seg.start_dts_90k => next_dts - seg.start_dts_90k,
            _ => {
                let span = (seg.last_dts_90k - seg.start_dts_90k).max(0);
                span + seg.last_frame_dur_90k.max(1500)
            }
        };
        let duration_sec = (raw_dur_90k as f64) / 90_000.0;

        if seg.bytes_written <= MIN_VALID_SEGMENT_BYTES
            || seg.frame_count == 0
            || !(0.05..=180.0).contains(&duration_sec)
        {
            let _ = fs::remove_file(&seg.tmp_path);
            return Ok(());
        }

        fs::rename(&seg.tmp_path, &seg.final_path)?;
        self.playlist.append_entry(
            &seg.final_name,
            duration_sec,
            seg.discontinuity_before,
        )?;

        self.next_index = seg.index + 1;
        self.segments_written += 1;
        self.persist_metadata_if_changed();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn segmenter_rotates_on_keyframes_and_appends_discontinuity_on_respawn() {
        let dir = tempdir().expect("tempdir");
        let cfg = SegmenterConfig::new(dir.path().to_path_buf(), 0, false, 2);
        let mut seg = HlsSegmenter::new(cfg).expect("init segmenter");

        // Fake H.264 keyframe payload large enough to pass MIN_VALID_SEGMENT_BYTES
        let mut idr = vec![0x00, 0x00, 0x00, 0x01, 0x09, 0xF0, 0x00, 0x00, 0x00, 0x01, 0x65];
        idr.resize(2500, 0xAA);

        // Push 2 seconds (60 frames at 30fps, keyframe every 30 frames)
        for frame in 0..90i64 {
            let dts = frame * 3000;
            let is_kf = frame % 60 == 0;
            seg.push_video(VideoCodec::H264, &idr, dts, dts, is_kf)
                .expect("push_video");
        }
        let written = seg.finish().expect("finish");
        assert_eq!(written, 2);
        assert!(dir.path().join("seg_00000.ts").is_file());
        assert!(dir.path().join("seg_00001.ts").is_file());

        // Simulate respawn at start_number=2 with discontinuity=true
        let cfg2 = SegmenterConfig::new(dir.path().to_path_buf(), 2, true, 2);
        let mut seg2 = HlsSegmenter::new(cfg2).expect("init respawn");
        for frame in 0..30i64 {
            let dts = frame * 3000;
            seg2.push_video(VideoCodec::H264, &idr, dts, dts, frame == 0)
                .expect("push_video respawn");
        }
        assert_eq!(seg2.finish().expect("finish respawn"), 1);

        let m3u8 = fs::read_to_string(dir.path().join("index.m3u8")).expect("read m3u8");
        assert!(m3u8.contains("seg_00000.ts"));
        assert!(m3u8.contains("seg_00001.ts"));
        assert!(m3u8.contains("#EXT-X-DISCONTINUITY\n"));
        assert!(m3u8.contains("seg_00002.ts"));
        assert!(!m3u8.contains("#EXT-X-ENDLIST"));
    }
}
