//! Keyframe-aligned HLS segmenter with atomic `.tmp` -> final rotation
//! (`seg_NNNNN.ts` for MPEG-TS or `init.mp4` + `seg_NNNNN.m4s` for CMAF fMP4)
//! and `append_list` `index.m3u8` updates matching StreamKeeper's contract.

use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::PathBuf;

use crate::error::Result;
use crate::fmp4::{
    annex_b_to_length_prefixed, build_avcc_from_sps_pps, build_hvcc_from_vps_sps_pps,
    build_init_segment, build_media_fragment, normalize_avcc, normalize_hvcc,
    parse_audio_specific_config, split_adts_frames, AudioSampleEntry, AudioTrackConfig,
    ContainerFormat, VideoSampleEntry, VideoTrackConfig,
};
use crate::mpegts::{MpegTsMuxer, VideoCodec, INITIAL_PTS_OFFSET_90K};
use crate::sps::{extract_annex_b_dimensions, StreamMetadata};

const PLAYLIST_NAME: &str = "index.m3u8";
const STREAM_META_NAME: &str = "stream_meta.json";
const WRITER_BUF_BYTES: usize = 64 * 1024;
/// Matches `packages/core/hls.py::MIN_VALID_SEGMENT_BYTES` for MPEG-TS.
const MIN_VALID_TS_SEGMENT_BYTES: usize = 1880;
/// Minimum valid CMAF fMP4 fragment size (`styp` + `moof` + `mdat` + payload).
const MIN_VALID_FMP4_SEGMENT_BYTES: usize = 256;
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
    pub container: ContainerFormat,
}

impl SegmenterConfig {
    #[must_use]
    pub fn new(
        out_dir: PathBuf,
        start_number: u32,
        discontinuity_on_first: bool,
        segment_seconds: u32,
    ) -> Self {
        Self {
            out_dir,
            start_number,
            discontinuity_on_first,
            segment_seconds: f64::from(segment_seconds.max(1)),
            soft_max_segment_bytes: SOFT_MAX_SEGMENT_BYTES,
            container: ContainerFormat::Ts,
        }
    }

    #[must_use]
    pub const fn with_container(mut self, container: ContainerFormat) -> Self {
        self.container = container;
        self
    }
}

struct Fmp4FragmentBuffer {
    video_base_dts_90k: u64,
    video_samples: Vec<VideoSampleEntry>,
    video_data: Vec<u8>,
    audio_base_dts_ticks: Option<u64>,
    audio_samples: Vec<AudioSampleEntry>,
    audio_data: Vec<u8>,
}

impl Fmp4FragmentBuffer {
    fn new(video_base_dts_90k: u64) -> Self {
        Self {
            video_base_dts_90k,
            video_samples: Vec::with_capacity(300),
            video_data: Vec::with_capacity(256 * 1024),
            audio_base_dts_ticks: None,
            audio_samples: Vec::with_capacity(512),
            audio_data: Vec::with_capacity(64 * 1024),
        }
    }
}

enum SegmentSink {
    Ts(BufWriter<File>),
    Fmp4(Fmp4FragmentBuffer),
}

struct OpenSegment {
    index: u32,
    tmp_path: PathBuf,
    final_path: PathBuf,
    final_name: String,
    sink: SegmentSink,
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
    container: ContainerFormat,
    header_lines: Vec<String>,
    body_buf: String,
    last_body_was_discontinuity: bool,
    last_emitted_map_uri: Option<String>,
    seen_any_segment: bool,
    target_duration: u32,
    /// (len, mtime) of the last playlist write performed by THIS segmenter.
    /// Used to detect external rewrites (telegram_splitter part-renames).
    last_written: Option<(u64, std::time::SystemTime)>,
}

fn extract_map_uri(line: &str) -> Option<&str> {
    let rest = line.strip_prefix("#EXT-X-MAP:URI=\"")?;
    let end = rest.find('"')?;
    let uri = &rest[..end];
    if uri.is_empty() {
        None
    } else {
        Some(uri)
    }
}

impl PlaylistState {
    fn load(path: PathBuf, min_target_duration: u32, container: ContainerFormat) -> Result<Self> {
        let mut header_lines = Vec::new();
        let mut body_buf = String::with_capacity(1024);
        let mut seen_any_segment = false;
        let mut last_body_was_discontinuity = false;
        let mut last_emitted_map_uri: Option<String> = None;
        let mut target_duration = min_target_duration.max(1);
        let mut last_written: Option<(u64, std::time::SystemTime)> = None;

        if path.exists() {
            let existing = fs::read_to_string(&path)?;
            if let Ok(meta) = fs::metadata(&path) {
                last_written = Some((meta.len(), meta.modified().unwrap_or(std::time::UNIX_EPOCH)));
            }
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
                if let Some(uri) = extract_map_uri(line) {
                    last_emitted_map_uri = Some(uri.to_owned());
                }
                if !seen_any_segment
                    && (line == "#EXTM3U"
                        || line.starts_with("#EXT-X-VERSION:")
                        || line.starts_with("#EXT-X-MEDIA-SEQUENCE:")
                        || line == "#EXT-X-INDEPENDENT-SEGMENTS"
                        || line.starts_with("#EXT-X-PLAYLIST-TYPE:"))
                {
                    if !line.starts_with("#EXT-X-PLAYLIST-TYPE:") {
                        if container == ContainerFormat::Fmp4 && line.starts_with("#EXT-X-VERSION:")
                        {
                            header_lines.push("#EXT-X-VERSION:7".to_owned());
                        } else {
                            header_lines.push(line.to_owned());
                        }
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
            container,
            header_lines,
            body_buf,
            last_body_was_discontinuity,
            last_emitted_map_uri,
            seen_any_segment,
            target_duration,
            last_written,
        })
    }

    #[must_use]
    fn last_map_uri(&self) -> Option<&str> {
        self.last_emitted_map_uri.as_deref()
    }

    /// Atomically append a segment entry to `index.m3u8` without re-reading or
    /// re-parsing the existing playlist from disk on every rotation.
    fn append_entry(
        &mut self,
        seg_name: &str,
        duration_sec: f64,
        discontinuity: bool,
        map_uri: Option<&str>,
    ) -> Result<()> {
        // Finding 17: an external uploader (telegram_splitter) may have rewritten
        // index.m3u8 on disk (oversized segment -> _pNN parts). If the file changed
        // since OUR last write, reload it so this rotation never clobbers the parts.
        let externally_changed = match (self.last_written, fs::metadata(&self.path)) {
            (Some((len, mtime)), Ok(meta)) => {
                meta.len() != len || meta.modified().ok() != Some(mtime)
            }
            (None, Ok(_)) => true,
            (_, Err(_)) => false,
        };
        if externally_changed {
            let reloaded = Self::load(self.path.clone(), self.target_duration, self.container)?;
            *self = reloaded;
        }
        let seg_target = duration_sec.ceil().max(1.0) as u32;
        self.target_duration = self.target_duration.max(seg_target);

        if discontinuity && self.seen_any_segment && !self.last_body_was_discontinuity {
            self.body_buf.push_str("#EXT-X-DISCONTINUITY\n");
        }
        if let Some(uri) = map_uri {
            if self.last_emitted_map_uri.as_deref() != Some(uri) {
                let _ = writeln!(self.body_buf, "#EXT-X-MAP:URI=\"{uri}\"");
                self.last_emitted_map_uri = Some(uri.to_owned());
            }
        }
        let _ = writeln!(self.body_buf, "#EXTINF:{duration_sec:.6},");
        self.body_buf.push_str(seg_name);
        self.body_buf.push('\n');
        self.seen_any_segment = true;
        self.last_body_was_discontinuity = false;

        let default_version = match self.container {
            ContainerFormat::Ts => "#EXT-X-VERSION:3\n",
            ContainerFormat::Fmp4 => "#EXT-X-VERSION:7\n",
        };
        let mut header = String::with_capacity(256);
        if self.header_lines.is_empty() {
            header.push_str("#EXTM3U\n");
            header.push_str(default_version);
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
        self.last_written = fs::metadata(&self.path)
            .ok()
            .map(|m| (m.len(), m.modified().unwrap_or(std::time::UNIX_EPOCH)));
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
    /// Timestamp rebase offset: for MPEG-TS starts at `INITIAL_PTS_OFFSET_90K` (1.4s);
    /// for CMAF fMP4 starts cleanly at `0`.
    ts_base_offset_90k: Option<i64>,
    last_in_video_dts_90k: Option<i64>,
    last_video_frame_dur_90k: i64,
    audio_only_elapsed_90k: i64,
    first_audio_in_dts_90k: Option<i64>,
    resolution: Option<(u32, u32)>,
    persisted_meta: StreamMetadata,
    // CMAF / fMP4 state
    fmp4_video_cfg: Option<VideoTrackConfig>,
    fmp4_audio_cfg: Option<AudioTrackConfig>,
    fmp4_vps: Vec<Vec<u8>>,
    fmp4_sps: Vec<Vec<u8>>,
    fmp4_pps: Vec<Vec<u8>>,
    fmp4_next_audio_ticks: Option<u64>,
    active_map_uri: Option<String>,
    active_init_bytes: Option<Vec<u8>>,
}

impl HlsSegmenter {
    pub fn new(cfg: SegmenterConfig) -> Result<Self> {
        fs::create_dir_all(&cfg.out_dir)?;
        let start = cfg.start_number;
        let discont = cfg.discontinuity_on_first;
        let container = cfg.container;
        let playlist = PlaylistState::load(
            cfg.out_dir.join(PLAYLIST_NAME),
            cfg.segment_seconds.ceil() as u32,
            container,
        )?;
        let active_map_uri = playlist.last_map_uri().map(str::to_owned);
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
            fmp4_video_cfg: None,
            fmp4_audio_cfg: None,
            fmp4_vps: Vec::new(),
            fmp4_sps: Vec::new(),
            fmp4_pps: Vec::new(),
            fmp4_next_audio_ticks: None,
            active_map_uri,
            active_init_bytes: None,
        })
    }

    #[must_use]
    pub const fn segments_written(&self) -> u32 {
        self.segments_written
    }

    #[must_use]
    pub const fn container(&self) -> ContainerFormat {
        self.cfg.container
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
            if let Some(vcfg) = self.fmp4_video_cfg.as_mut() {
                vcfg.width = width.min(u32::from(u16::MAX)) as u16;
                vcfg.height = height.min(u32::from(u16::MAX)) as u16;
            }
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
        if changed && self.cfg.container == ContainerFormat::Ts {
            if let Some(seg) = self.current.as_mut() {
                if let SegmentSink::Ts(writer) = &mut seg.sink {
                    seg.bytes_written += self.muxer.write_pat_pmt(writer)?;
                }
            }
        }
        Ok(())
    }

    /// Supply raw `avcC`/`hvcC` decoder config from FLV sequence headers (used by fMP4 mode).
    pub fn configure_video_decoder_config(
        &mut self,
        codec: VideoCodec,
        raw_decoder_config: &[u8],
    ) -> Result<()> {
        self.configure_video(codec)?;
        if self.cfg.container != ContainerFormat::Fmp4 {
            return Ok(());
        }
        let normalized = match codec {
            VideoCodec::H264 => normalize_avcc(raw_decoder_config),
            VideoCodec::Hevc => normalize_hvcc(raw_decoder_config),
        };
        let Some(decoder_config) = normalized else {
            return Ok(());
        };
        let (w, h) = self.resolution.unwrap_or((1280, 720));
        let new_cfg = VideoTrackConfig {
            codec,
            width: w.min(u32::from(u16::MAX)) as u16,
            height: h.min(u32::from(u16::MAX)) as u16,
            decoder_config,
        };
        self.apply_fmp4_video_config(new_cfg)
    }

    fn apply_fmp4_video_config(&mut self, new_cfg: VideoTrackConfig) -> Result<()> {
        if self.fmp4_video_cfg.as_ref() == Some(&new_cfg) {
            return Ok(());
        }
        // If an init segment was already emitted with a DIFFERENT video config, split cleanly
        // so the new config receives its own `#EXT-X-DISCONTINUITY` + `#EXT-X-MAP:URI="init_NNNNN.mp4"`.
        if self.active_init_bytes.is_some() {
            self.mark_discontinuity()?;
        }
        self.fmp4_video_cfg = Some(new_cfg);
        Ok(())
    }

    pub fn configure_audio(&mut self) -> Result<()> {
        let changed = self.muxer.set_has_audio(true);
        if changed && self.cfg.container == ContainerFormat::Ts {
            if let Some(seg) = self.current.as_mut() {
                if let SegmentSink::Ts(writer) = &mut seg.sink {
                    seg.bytes_written += self.muxer.write_pat_pmt(writer)?;
                }
            }
        }
        Ok(())
    }

    /// Supply raw `AudioSpecificConfig` bytes from FLV audio sequence headers (used by fMP4 mode).
    pub fn configure_audio_specific_config(&mut self, asc: &[u8]) -> Result<()> {
        self.configure_audio()?;
        if self.cfg.container != ContainerFormat::Fmp4 {
            return Ok(());
        }
        let Some(cfg) = parse_audio_specific_config(asc) else {
            return Ok(());
        };
        self.apply_fmp4_audio_config(cfg)
    }

    fn apply_fmp4_audio_config(&mut self, new_cfg: AudioTrackConfig) -> Result<()> {
        if self.fmp4_audio_cfg.as_ref() == Some(&new_cfg) {
            return Ok(());
        }
        if self.active_init_bytes.is_some() {
            self.mark_discontinuity()?;
        }
        self.fmp4_audio_cfg = Some(new_cfg);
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
        self.fmp4_next_audio_ticks = None;
        if self.segments_written > 0 || self.cfg.start_number > 0 {
            self.pending_discontinuity = true;
        }
        Ok(())
    }

    fn map_timestamps(&mut self, raw_pts_90k: i64, raw_dts_90k: i64) -> (i64, i64) {
        let initial_offset = match self.cfg.container {
            ContainerFormat::Ts => INITIAL_PTS_OFFSET_90K,
            ContainerFormat::Fmp4 => 0,
        };
        let base = *self
            .ts_base_offset_90k
            .get_or_insert(initial_offset - raw_dts_90k);
        let dts = (raw_dts_90k + base).max(0);
        let pts = match self.cfg.container {
            ContainerFormat::Ts => (raw_pts_90k + base).max(dts),
            ContainerFormat::Fmp4 => raw_pts_90k + base,
        };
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
                self.configure_resolution(w, h);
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

        if self.cfg.container == ContainerFormat::Fmp4 {
            return self.push_video_fmp4(codec, annex_b, pts_90k, dts_90k, is_keyframe);
        }

        // MPEG-TS path: wait for the first keyframe before starting the very first segment
        // so every segment is guaranteed independent (`#EXT-X-INDEPENDENT-SEGMENTS`).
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
                if let SegmentSink::Ts(writer) = &mut seg.sink {
                    // Re-emit PAT+PMT before intra-segment keyframes for fast player seek.
                    seg.bytes_written += self.muxer.write_pat_pmt(writer)?;
                }
            }
        }

        if let Some(seg) = self.current.as_mut() {
            if let SegmentSink::Ts(writer) = &mut seg.sink {
                seg.bytes_written += self
                    .muxer
                    .write_video_pes(writer, annex_b, pts_90k, dts_90k, is_keyframe)?;
            }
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

    fn push_video_fmp4(
        &mut self,
        codec: VideoCodec,
        annex_b: &[u8],
        pts_90k: i64,
        dts_90k: i64,
        is_keyframe: bool,
    ) -> Result<()> {
        let mut sample_buf = Vec::with_capacity(annex_b.len().min(256 * 1024));
        let (written, params) = annex_b_to_length_prefixed(codec, annex_b, &mut sample_buf);

        if let Some((w, h)) = params.dimensions {
            self.configure_resolution(w, h);
        }
        if !params.vps.is_empty() {
            self.fmp4_vps = params.vps;
        }
        if !params.sps.is_empty() {
            self.fmp4_sps = params.sps;
        }
        if !params.pps.is_empty() {
            self.fmp4_pps = params.pps;
        }

        // Synthesize avcC/hvcC from inline parameter sets when no FLV decoder config arrived (e.g. HLS .ts input).
        if self.fmp4_video_cfg.is_none() && !self.fmp4_sps.is_empty() && !self.fmp4_pps.is_empty()
        {
            let built = match codec {
                VideoCodec::H264 => build_avcc_from_sps_pps(&self.fmp4_sps, &self.fmp4_pps),
                VideoCodec::Hevc => {
                    build_hvcc_from_vps_sps_pps(&self.fmp4_vps, &self.fmp4_sps, &self.fmp4_pps)
                }
            };
            if let Some(decoder_config) = built {
                let (w, h) = self.resolution.unwrap_or((1280, 720));
                self.apply_fmp4_video_config(VideoTrackConfig {
                    codec,
                    width: w.min(u32::from(u16::MAX)) as u16,
                    height: h.min(u32::from(u16::MAX)) as u16,
                    decoder_config,
                })?;
            }
        }

        if written == 0 || self.fmp4_video_cfg.is_none() {
            return Ok(());
        }

        if self.current.is_none() {
            if !is_keyframe {
                return Ok(());
            }
            self.open_new_segment(dts_90k, true)?;
        } else if is_keyframe {
            let should_rotate = {
                let seg = self.current.as_ref().expect("checked is_some");
                let elapsed_sec = (dts_90k - seg.start_dts_90k) as f64 / 90_000.0;
                let hit_duration = elapsed_sec >= (self.cfg.segment_seconds - 0.25).max(0.5);
                let hit_size = seg.bytes_written >= self.cfg.soft_max_segment_bytes;
                seg.frame_count > 0 && (hit_duration || hit_size)
            };
            if should_rotate {
                self.finalize_current(Some(dts_90k))?;
                self.open_new_segment(dts_90k, true)?;
            }
        }

        if let Some(seg) = self.current.as_mut() {
            if let SegmentSink::Fmp4(frag) = &mut seg.sink {
                if frag.video_samples.is_empty() {
                    frag.video_base_dts_90k = dts_90k.max(0) as u64;
                }
                frag.video_data.extend_from_slice(&sample_buf);
                frag.video_samples.push(VideoSampleEntry {
                    dts_90k,
                    pts_90k,
                    size: written as u32,
                    is_keyframe,
                });
                seg.bytes_written += written;
            }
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

        if self.cfg.container == ContainerFormat::Fmp4 {
            return self.push_audio_fmp4(adts_payload, pts_90k);
        }

        if let Some(seg) = self.current.as_mut() {
            if let SegmentSink::Ts(writer) = &mut seg.sink {
                seg.bytes_written += self.muxer.write_audio_pes(writer, adts_payload, pts_90k)?;
            }
            if self.muxer.video_codec().is_none() && pts_90k > seg.last_dts_90k {
                seg.last_dts_90k = pts_90k;
                seg.frame_count += 1;
            }
        }
        Ok(())
    }

    fn push_audio_fmp4(&mut self, adts_payload: &[u8], pts_90k: i64) -> Result<()> {
        let frames = split_adts_frames(adts_payload);
        if frames.is_empty() {
            return Ok(());
        }
        if self.fmp4_audio_cfg.is_none() {
            self.apply_fmp4_audio_config(frames[0].0.clone())?;
        }
        let sample_rate = self
            .fmp4_audio_cfg
            .as_ref()
            .map_or(frames[0].0.sample_rate, |c| c.sample_rate);
        let expected_ticks = ((u128::from(pts_90k.max(0) as u64)) * u128::from(sample_rate) / 90_000)
            as u64;

        // Keep exact 1024-sample cadence across AAC frames (zero 90kHz rounding drift),
        // snapping forward only on genuine >250ms audio gaps.
        let mut cursor_ticks = match self.fmp4_next_audio_ticks {
            None => expected_ticks,
            Some(prev) => {
                if expected_ticks > prev && expected_ticks - prev > u64::from(sample_rate) / 4 {
                    expected_ticks
                } else {
                    prev
                }
            }
        };

        if let Some(seg) = self.current.as_mut() {
            if let SegmentSink::Fmp4(frag) = &mut seg.sink {
                if frag.audio_base_dts_ticks.is_none() {
                    frag.audio_base_dts_ticks = Some(cursor_ticks);
                }
                for (_, raw_aac) in &frames {
                    frag.audio_data.extend_from_slice(raw_aac);
                    frag.audio_samples.push(AudioSampleEntry {
                        duration_ticks: 1024,
                        size: raw_aac.len() as u32,
                    });
                    seg.bytes_written += raw_aac.len();
                    cursor_ticks = cursor_ticks.saturating_add(1024);
                }
            }
            if self.muxer.video_codec().is_none() && pts_90k > seg.last_dts_90k {
                seg.last_dts_90k = pts_90k;
                seg.frame_count += frames.len() as u64;
            }
        }
        self.fmp4_next_audio_ticks = Some(cursor_ticks);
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
        let ext = self.cfg.container.segment_ext();
        let final_name = format!("seg_{index:05}.{ext}");
        let tmp_name = format!("{final_name}.tmp");
        let tmp_path = self.cfg.out_dir.join(tmp_name);
        let final_path = self.cfg.out_dir.join(&final_name);

        let (sink, header_bytes) = match self.cfg.container {
            ContainerFormat::Ts => {
                let file = File::create(&tmp_path)?;
                let mut writer = BufWriter::with_capacity(WRITER_BUF_BYTES, file);
                self.muxer.on_new_segment();
                let written = self.muxer.write_pat_pmt(&mut writer)?;
                (SegmentSink::Ts(writer), written)
            }
            ContainerFormat::Fmp4 => {
                let frag = Fmp4FragmentBuffer::new(start_dts_90k.max(0) as u64);
                (SegmentSink::Fmp4(frag), 0)
            }
        };

        let discont = self.pending_discontinuity;
        self.pending_discontinuity = false;

        self.current = Some(OpenSegment {
            index,
            tmp_path,
            final_path,
            final_name,
            sink,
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

    fn ensure_fmp4_init(&mut self, seg_index: u32) -> Result<String> {
        let init_bytes = build_init_segment(
            self.fmp4_video_cfg.as_ref(),
            self.fmp4_audio_cfg.as_ref(),
        );
        if self.active_init_bytes.as_deref() == Some(init_bytes.as_slice()) {
            if let Some(existing) = &self.active_map_uri {
                return Ok(existing.clone());
            }
        }
        // On respawn, check if the on-disk init segment already matches byte-for-byte.
        if let Some(existing) = &self.active_map_uri {
            let existing_path = self.cfg.out_dir.join(existing);
            if let Ok(on_disk) = fs::read(&existing_path) {
                if on_disk == init_bytes {
                    self.active_init_bytes = Some(init_bytes);
                    return Ok(existing.clone());
                }
            }
        }
        let init_name = if self.active_map_uri.is_none() && seg_index == 0 {
            "init.mp4".to_owned()
        } else {
            format!("init_{seg_index:05}.mp4")
        };
        let tmp_path = self.cfg.out_dir.join(format!("{init_name}.tmp"));
        let final_path = self.cfg.out_dir.join(&init_name);
        fs::write(&tmp_path, &init_bytes)?;
        fs::rename(&tmp_path, &final_path)?;
        self.active_map_uri = Some(init_name.clone());
        self.active_init_bytes = Some(init_bytes);
        Ok(init_name)
    }

    fn finalize_current(&mut self, next_start_dts_90k: Option<i64>) -> Result<()> {
        let Some(seg) = self.current.take() else {
            return Ok(());
        };

        let raw_dur_90k = match next_start_dts_90k {
            Some(next_dts) if next_dts > seg.start_dts_90k => next_dts - seg.start_dts_90k,
            _ => {
                let span = (seg.last_dts_90k - seg.start_dts_90k).max(0);
                span + seg.last_frame_dur_90k.max(1500)
            }
        };
        let duration_sec = (raw_dur_90k as f64) / 90_000.0;

        match seg.sink {
            SegmentSink::Ts(mut writer) => {
                writer.flush()?;
                drop(writer);
                if seg.bytes_written <= MIN_VALID_TS_SEGMENT_BYTES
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
                    None,
                )?;
            }
            SegmentSink::Fmp4(frag) => {
                if seg.frame_count == 0
                    || !(0.05..=180.0).contains(&duration_sec)
                    || (frag.video_samples.is_empty() && frag.audio_samples.is_empty())
                {
                    return Ok(());
                }
                let default_v_dur = seg.last_frame_dur_90k.clamp(1, 90_000) as u32;
                let frag_bytes = build_media_fragment(
                    seg.index.saturating_add(1),
                    frag.video_base_dts_90k,
                    &frag.video_samples,
                    default_v_dur,
                    &frag.video_data,
                    frag.audio_base_dts_ticks.unwrap_or(0),
                    &frag.audio_samples,
                    &frag.audio_data,
                );
                if frag_bytes.len() <= MIN_VALID_FMP4_SEGMENT_BYTES {
                    return Ok(());
                }
                // Always write `init.mp4` atomically BEFORE publishing the fragment to disk & playlist.
                let map_uri = self.ensure_fmp4_init(seg.index)?;
                fs::write(&seg.tmp_path, &frag_bytes)?;
                fs::rename(&seg.tmp_path, &seg.final_path)?;
                self.playlist.append_entry(
                    &seg.final_name,
                    duration_sec,
                    seg.discontinuity_before,
                    Some(&map_uri),
                )?;
            }
        }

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
    fn append_entry_preserves_external_part_rewrite() {
        // Finding 17 repro: telegram_splitter rewrites an oversized segment into
        // _pNN parts on disk mid-recording. The next rotation must NOT clobber them.
        let dir = tempdir().expect("tempdir");
        let cfg = SegmenterConfig::new(dir.path().to_path_buf(), 0, false, 2);
        let mut seg = HlsSegmenter::new(cfg).expect("init segmenter");
        let mut idr = vec![
            0x00, 0x00, 0x00, 0x01, 0x09, 0xF0, 0x00, 0x00, 0x00, 0x01, 0x65,
        ];
        idr.resize(2500, 0xAA);
        // frame 60 is a keyframe -> rotation finalizes seg_00000.ts, opens seg_00001.
        for frame in 0..=60i64 {
            let dts = frame * 3000;
            seg.push_video(VideoCodec::H264, &idr, dts, dts, frame % 60 == 0)
                .expect("push_video");
        }
        let pl = dir.path().join("index.m3u8");
        let body = fs::read_to_string(&pl).expect("read playlist");
        assert!(body.contains("seg_00000.ts"));
        let rewritten = body.replace(
            "seg_00000.ts",
            "seg_00000_p00.ts\n#EXTINF:1.000000,\nseg_00000_p01.ts",
        );
        fs::write(&pl, rewritten).expect("external rewrite");
        for frame in 61..120i64 {
            let dts = frame * 3000;
            seg.push_video(VideoCodec::H264, &idr, dts, dts, false)
                .expect("push_video 2");
        }
        seg.finish().expect("finish");
        let m3u8 = fs::read_to_string(&pl).expect("read final playlist");
        assert!(m3u8.contains("seg_00000_p00.ts"), "part names must survive rotation");
        assert!(m3u8.contains("seg_00000_p01.ts"));
        assert!(m3u8.contains("seg_00001.ts"));
        assert!(!m3u8.contains("\nseg_00000.ts\n"), "oversized original must not resurrect");
    }

    #[test]
    fn segmenter_rotates_on_keyframes_and_appends_discontinuity_on_respawn() {
        let dir = tempdir().expect("tempdir");
        let cfg = SegmenterConfig::new(dir.path().to_path_buf(), 0, false, 2);
        let mut seg = HlsSegmenter::new(cfg).expect("init segmenter");

        // Fake H.264 keyframe payload large enough to pass MIN_VALID_TS_SEGMENT_BYTES
        let mut idr = vec![
            0x00, 0x00, 0x00, 0x01, 0x09, 0xF0, 0x00, 0x00, 0x00, 0x01, 0x65,
        ];
        idr.resize(2500, 0xAA);

        // Push 2 seconds (60 frames at 30fps, keyframe every 60 frames)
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

    #[test]
    fn fmp4_segmenter_emits_init_mp4_m4s_and_reuses_identical_init_on_respawn() {
        let dir = tempdir().expect("tempdir");
        let cfg = SegmenterConfig::new(dir.path().to_path_buf(), 0, false, 2)
            .with_container(ContainerFormat::Fmp4);
        let mut seg = HlsSegmenter::new(cfg).expect("init fmp4 segmenter");

        // Real High Profile 1920x1080 H.264 SPS + PPS + IDR payload
        let sps: [u8; 27] = [
            0x67, 0x64, 0x00, 0x28, 0xAC, 0xD9, 0x40, 0x78, 0x02, 0x27, 0xE5, 0xC0, 0x44, 0x00,
            0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xF0, 0x3C, 0x60, 0xC6, 0x58,
        ];
        let pps: [u8; 4] = [0x68, 0xEE, 0x3C, 0x80];
        let mut keyframe = Vec::new();
        keyframe.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
        keyframe.extend_from_slice(&sps);
        keyframe.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
        keyframe.extend_from_slice(&pps);
        keyframe.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65]);
        keyframe.resize(1500, 0xBB);

        let adts: [u8; 11] = [
            0xFF, 0xF1, 0x50, 0x80, 0x01, 0x7F, 0xFC, 0xDE, 0xAD, 0xBE, 0xEF,
        ];

        for frame in 0..90i64 {
            let dts = frame * 3000;
            seg.push_video(VideoCodec::H264, &keyframe, dts + 3000, dts, frame % 60 == 0)
                .expect("push_video");
            seg.push_audio(&adts, dts).expect("push_audio");
        }
        let written = seg.finish().expect("finish fmp4");
        assert_eq!(written, 2);
        assert!(dir.path().join("init.mp4").is_file());
        assert!(dir.path().join("seg_00000.m4s").is_file());
        assert!(dir.path().join("seg_00001.m4s").is_file());

        let init_bytes = fs::read(dir.path().join("init.mp4")).expect("read init.mp4");
        let probed = crate::sps::probe_fmp4_init_metadata(&init_bytes);
        assert_eq!(probed.resolution.as_deref(), Some("1920x1080"));
        assert_eq!(probed.video_codec.as_deref(), Some("h264"));
        assert_eq!(probed.audio_codec.as_deref(), Some("aac"));

        // Respawn with identical codec/resolution should reuse `init.mp4`
        let cfg2 = SegmenterConfig::new(dir.path().to_path_buf(), 2, true, 2)
            .with_container(ContainerFormat::Fmp4);
        let mut seg2 = HlsSegmenter::new(cfg2).expect("respawn fmp4");
        for frame in 0..30i64 {
            let dts = frame * 3000;
            seg2.push_video(VideoCodec::H264, &keyframe, dts, dts, frame == 0)
                .expect("push_video respawn");
            seg2.push_audio(&adts, dts).expect("push_audio respawn");
        }
        assert_eq!(seg2.finish().expect("finish respawn"), 1);
        assert!(!dir.path().join("init_00002.mp4").exists());

        let m3u8 = fs::read_to_string(dir.path().join("index.m3u8")).expect("read m3u8");
        assert!(m3u8.contains("#EXT-X-VERSION:7"));
        assert_eq!(m3u8.matches("#EXT-X-MAP:URI=\"init.mp4\"").count(), 1);
        assert!(m3u8.contains("seg_00000.m4s"));
        assert!(m3u8.contains("seg_00002.m4s"));
        assert!(m3u8.contains("#EXT-X-DISCONTINUITY\n"));
    }
}
