//! Streaming HTTP-FLV demuxer supporting:
//! - Standard FLV H.264 / AVC (`CodecID = 7`)
//! - China-CDN / SRS / ZLMediaKit legacy HEVC (`CodecID = 12`)
//! - Enhanced FLV / E-RTMP (`IsExHeader`, FourCC `hvc1` / `avc1`)
//! - AAC Audio (`SoundFormat = 10`, `AudioSpecificConfig` -> 7-byte ADTS header)
//!
//! Bounded-memory streaming design: consumes incremental `Bytes` chunks into a
//! reusable `BytesMut` buffer without buffering the full stream.

use bytes::{Buf, BytesMut};

use crate::error::{Result, TransmuxError};
use crate::mpegts::VideoCodec;
use crate::sps::{parse_h264_sps_dimensions, parse_hevc_sps_dimensions};

const MAX_FLV_TAG_SIZE: usize = 16 * 1024 * 1024;
const SHRINK_THRESHOLD_BYTES: usize = 512 * 1024;
const INITIAL_BUF_CAPACITY: usize = 64 * 1024;

const ANNEX_B_START_CODE: [u8; 4] = [0x00, 0x00, 0x00, 0x01];
const H264_AUD: [u8; 6] = [0x00, 0x00, 0x00, 0x01, 0x09, 0xF0];
const HEVC_AUD: [u8; 7] = [0x00, 0x00, 0x00, 0x01, 0x46, 0x01, 0x50];

/// Parsed media event emitted by [`FlvDemuxer`].
/// Borrows frame slices directly from reusable demuxer scratch buffers for zero
/// per-frame heap allocations on the live recording hot path.
#[derive(Debug)]
pub enum FlvEvent<'a> {
    VideoConfig {
        codec: VideoCodec,
        resolution: Option<(u32, u32)>,
        decoder_config: &'a [u8],
    },
    AudioConfig {
        asc: &'a [u8],
    },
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

#[derive(Debug, Clone, Copy)]
struct AacConfig {
    /// ADTS 2-bit profile (`audioObjectType - 1`, mapped to LC=1 for HE-AAC SBR/PS).
    adts_profile: u8,
    sampling_freq_index: u8,
    channel_config: u8,
}

impl AacConfig {
    fn parse(asc: &[u8]) -> Result<Self> {
        if asc.len() < 2 {
            return Err(TransmuxError::Parse("truncated AAC AudioSpecificConfig".into()));
        }
        let mut aot = (asc[0] >> 3) & 0x1F;
        let (sampling_freq_index, channel_config) = if aot == 31 {
            if asc.len() < 3 {
                return Err(TransmuxError::Parse("truncated extended AAC AudioSpecificConfig".into()));
            }
            aot = 32 + (((asc[0] & 0x07) << 3) | ((asc[1] >> 5) & 0x07));
            (
                (asc[1] >> 1) & 0x0F,
                ((asc[1] & 0x01) << 3) | ((asc[2] >> 5) & 0x07),
            )
        } else {
            (
                ((asc[0] & 0x07) << 1) | ((asc[1] >> 7) & 0x01),
                (asc[1] >> 3) & 0x0F,
            )
        };
        if sampling_freq_index >= 13 {
            return Err(TransmuxError::Unsupported(format!(
                "unsupported AAC sampling_freq_index {sampling_freq_index}"
            )));
        }
        // SBR (5) and PS (29) carry an AAC-LC core in ADTS transport.
        let effective_aot = match aot {
            1..=4 => aot,
            5 | 29 => 2,
            _ => {
                return Err(TransmuxError::Unsupported(format!(
                    "unsupported AAC audioObjectType {aot}"
                )));
            }
        };
        Ok(Self {
            adts_profile: (effective_aot - 1) & 0x03,
            sampling_freq_index,
            channel_config: if channel_config == 0 { 2 } else { channel_config },
        })
    }

    fn write_adts_header(&self, out: &mut Vec<u8>, raw_aac_len: usize) -> Result<()> {
        let frame_len = 7 + raw_aac_len;
        if frame_len > 0x1FFF {
            return Err(TransmuxError::Parse(format!(
                "AAC frame too large for ADTS header: {frame_len}"
            )));
        }
        let fl = frame_len as u16;
        out.push(0xFF);
        out.push(0xF1); // MPEG-4, layer=00, protection_absent=1 (no CRC)
        out.push(
            (self.adts_profile << 6)
                | ((self.sampling_freq_index & 0x0F) << 2)
                | ((self.channel_config >> 2) & 0x01),
        );
        out.push(((self.channel_config & 0x03) << 6) | ((fl >> 11) as u8 & 0x03));
        out.push(((fl >> 3) & 0xFF) as u8);
        out.push((((fl & 0x07) as u8) << 5) | 0x1F);
        out.push(0xFC);
        Ok(())
    }
}

/// Incremental streaming FLV demuxer.
pub struct FlvDemuxer {
    buf: BytesMut,
    header_parsed: bool,
    video_codec: Option<VideoCodec>,
    resolution: Option<(u32, u32)>,
    nal_length_size: usize,
    // Parameter sets cached for inline Annex-B injection on every keyframe
    vps: Vec<Vec<u8>>,
    sps: Vec<Vec<u8>>,
    pps: Vec<Vec<u8>>,
    video_decoder_config: Vec<u8>,
    aac_config: Option<AacConfig>,
    audio_specific_config: Vec<u8>,
    // 32-bit FLV millisecond timestamp unwrap state
    last_raw_ts_ms: Option<u32>,
    ts_wrap_offset_ms: i64,
    // Scratch buffers reused across frames to eliminate per-frame heap allocations
    frame_scratch: Vec<u8>,
    adts_scratch: Vec<u8>,
}

impl Default for FlvDemuxer {
    fn default() -> Self {
        Self::new()
    }
}

impl FlvDemuxer {
    #[must_use]
    pub fn new() -> Self {
        Self {
            buf: BytesMut::with_capacity(INITIAL_BUF_CAPACITY),
            header_parsed: false,
            video_codec: None,
            resolution: None,
            nal_length_size: 4,
            vps: Vec::new(),
            sps: Vec::new(),
            pps: Vec::new(),
            video_decoder_config: Vec::new(),
            aac_config: None,
            audio_specific_config: Vec::new(),
            last_raw_ts_ms: None,
            ts_wrap_offset_ms: 0,
            frame_scratch: Vec::with_capacity(32 * 1024),
            adts_scratch: Vec::with_capacity(2 * 1024),
        }
    }

    #[must_use]
    pub const fn header_parsed(&self) -> bool {
        self.header_parsed
    }

    #[must_use]
    pub const fn video_codec(&self) -> Option<VideoCodec> {
        self.video_codec
    }

    /// Feed a chunk of network bytes and invoke `on_event` for every parsed FLV tag.
    pub fn push_bytes<F>(&mut self, chunk: &[u8], mut on_event: F) -> Result<()>
    where
        F: FnMut(FlvEvent<'_>) -> Result<()>,
    {
        self.buf.extend_from_slice(chunk);

        if !self.header_parsed {
            if self.buf.len() < 13 {
                return Ok(());
            }
            if &self.buf[0..3] != b"FLV" {
                return Err(TransmuxError::Parse("missing FLV magic header".into()));
            }
            let data_offset = u32::from_be_bytes([self.buf[5], self.buf[6], self.buf[7], self.buf[8]]) as usize;
            if !(9..=1024).contains(&data_offset) {
                return Err(TransmuxError::Parse(format!("invalid FLV header length {data_offset}")));
            }
            if self.buf.len() < data_offset + 4 {
                return Ok(());
            }
            // Skip FLV header + initial PreviousTagSize0 (4 bytes)
            self.buf.advance(data_offset + 4);
            self.header_parsed = true;
        }

        loop {
            // Each tag: 11-byte header + data_size + 4-byte PreviousTagSize
            if self.buf.len() < 11 {
                break;
            }
            let tag_type = self.buf[0] & 0x1F;
            let data_size = ((self.buf[1] as usize) << 16)
                | ((self.buf[2] as usize) << 8)
                | (self.buf[3] as usize);
            if data_size > MAX_FLV_TAG_SIZE {
                return Err(TransmuxError::Parse(format!(
                    "FLV tag exceeds max size ({data_size} bytes)"
                )));
            }
            let total_tag_len = 11 + data_size + 4;
            if self.buf.len() < total_tag_len {
                break;
            }

            let raw_ts_ms = ((u32::from(self.buf[7])) << 24)
                | ((u32::from(self.buf[4])) << 16)
                | ((u32::from(self.buf[5])) << 8)
                | u32::from(self.buf[6]);
            let dts_ms = self.unwrap_ts_ms(raw_ts_ms);

            // Split off this single tag so `self` can be mutably borrowed cleanly.
            let tag_bytes = self.buf.split_to(total_tag_len);
            let payload = &tag_bytes[11..11 + data_size];

            match tag_type {
                8 => {
                    if let Some(ev) = self.handle_audio_tag(payload, dts_ms)? {
                        on_event(ev)?;
                    }
                }
                9 => {
                    if let Some(ev) = self.handle_video_tag(payload, dts_ms)? {
                        on_event(ev)?;
                    }
                }
                18 => {
                    // AMF ScriptData (onMetaData) — ignored safely.
                }
                _ => {
                    // Ignore unknown/padding tag types.
                }
            }
        }

        // Release excess capacity after a large IDR burst to keep steady-state RAM tiny.
        if self.buf.is_empty() && self.buf.capacity() > SHRINK_THRESHOLD_BYTES {
            self.buf = BytesMut::with_capacity(INITIAL_BUF_CAPACITY);
        }
        Ok(())
    }

    fn unwrap_ts_ms(&mut self, raw_ts_ms: u32) -> i64 {
        if let Some(prev) = self.last_raw_ts_ms {
            // Detect 32-bit wraparound (forward wrap across 2^32 ms ≈ 49.7 days)
            if prev > 0xE000_0000 && raw_ts_ms < 0x2000_0000 {
                self.ts_wrap_offset_ms += 1i64 << 32;
            }
        }
        self.last_raw_ts_ms = Some(raw_ts_ms);
        i64::from(raw_ts_ms) + self.ts_wrap_offset_ms
    }

    fn handle_audio_tag(&mut self, data: &[u8], dts_ms: i64) -> Result<Option<FlvEvent<'_>>> {
        if data.is_empty() {
            return Ok(None);
        }
        let sound_format = (data[0] >> 4) & 0x0F;
        if sound_format != 10 {
            return Err(TransmuxError::Unsupported(format!(
                "unsupported FLV audio SoundFormat {sound_format} (expected AAC=10)"
            )));
        }
        if data.len() < 2 {
            return Ok(None);
        }
        let aac_pkt_type = data[1];
        match aac_pkt_type {
            0 => {
                let asc = &data[2..];
                let cfg = AacConfig::parse(asc)?;
                self.aac_config = Some(cfg);
                self.audio_specific_config.clear();
                self.audio_specific_config.extend_from_slice(asc);
                Ok(Some(FlvEvent::AudioConfig {
                    asc: &self.audio_specific_config,
                }))
            }
            1 => {
                let raw_aac = &data[2..];
                if raw_aac.is_empty() {
                    return Ok(None);
                }
                let Some(cfg) = self.aac_config else {
                    // Wait until AudioSpecificConfig arrives.
                    return Ok(None);
                };
                self.adts_scratch.clear();
                cfg.write_adts_header(&mut self.adts_scratch, raw_aac.len())?;
                self.adts_scratch.extend_from_slice(raw_aac);
                Ok(Some(FlvEvent::AudioFrame {
                    adts: &self.adts_scratch,
                    pts_90k: dts_ms * 90,
                }))
            }
            _ => Ok(None),
        }
    }

    fn handle_video_tag(&mut self, data: &[u8], dts_ms: i64) -> Result<Option<FlvEvent<'_>>> {
        if data.is_empty() {
            return Ok(None);
        }
        let first = data[0];
        let is_ex_header = (first & 0x80) != 0;

        if is_ex_header {
            return self.handle_enhanced_video_tag(data, dts_ms);
        }

        let frame_type = (first >> 4) & 0x0F;
        let codec_id = first & 0x0F;
        let is_keyframe_hdr = frame_type == 1;

        match codec_id {
            7 => {
                // H.264 / AVC
                if data.len() < 5 {
                    return Ok(None);
                }
                let avc_pkt_type = data[1];
                let cts_ms = read_si24(&data[2..5]);
                match avc_pkt_type {
                    0 => {
                        let raw_cfg = &data[5..];
                        self.parse_avc_decoder_config(raw_cfg)?;
                        self.video_decoder_config.clear();
                        self.video_decoder_config.extend_from_slice(raw_cfg);
                        self.video_codec = Some(VideoCodec::H264);
                        Ok(Some(FlvEvent::VideoConfig {
                            codec: VideoCodec::H264,
                            resolution: self.resolution,
                            decoder_config: &self.video_decoder_config,
                        }))
                    }
                    1 => self.convert_avc_nalus(&data[5..], dts_ms, cts_ms, is_keyframe_hdr),
                    2 => Ok(None), // end of sequence
                    _ => Ok(None),
                }
            }
            12 => {
                // China-CDN / SRS / ZLMediaKit legacy HEVC in FLV
                if data.len() < 5 {
                    return Ok(None);
                }
                let pkt_type = data[1];
                let cts_ms = read_si24(&data[2..5]);
                match pkt_type {
                    0 => {
                        let raw_cfg = &data[5..];
                        self.parse_hevc_decoder_config(raw_cfg)?;
                        self.video_decoder_config.clear();
                        self.video_decoder_config.extend_from_slice(raw_cfg);
                        self.video_codec = Some(VideoCodec::Hevc);
                        Ok(Some(FlvEvent::VideoConfig {
                            codec: VideoCodec::Hevc,
                            resolution: self.resolution,
                            decoder_config: &self.video_decoder_config,
                        }))
                    }
                    1 => self.convert_hevc_nalus(&data[5..], dts_ms, cts_ms, is_keyframe_hdr),
                    2 => Ok(None),
                    _ => Ok(None),
                }
            }
            _ => Err(TransmuxError::Unsupported(format!(
                "unsupported FLV video CodecID {codec_id}"
            ))),
        }
    }

    fn handle_enhanced_video_tag(&mut self, data: &[u8], dts_ms: i64) -> Result<Option<FlvEvent<'_>>> {
        if data.len() < 5 {
            return Ok(None);
        }
        let first = data[0];
        let frame_type = (first >> 4) & 0x07;
        let pkt_type = first & 0x0F;
        let is_keyframe_hdr = frame_type == 1;
        let fourcc = &data[1..5];

        let codec = match fourcc {
            b"hvc1" => VideoCodec::Hevc,
            b"avc1" => VideoCodec::H264,
            _ => {
                let cc = String::from_utf8_lossy(fourcc);
                return Err(TransmuxError::Unsupported(format!(
                    "unsupported Enhanced FLV FourCC '{cc}'"
                )));
            }
        };

        match pkt_type {
            0 => {
                // SequenceStart
                let raw_cfg = &data[5..];
                match codec {
                    VideoCodec::H264 => self.parse_avc_decoder_config(raw_cfg)?,
                    VideoCodec::Hevc => self.parse_hevc_decoder_config(raw_cfg)?,
                }
                self.video_decoder_config.clear();
                self.video_decoder_config.extend_from_slice(raw_cfg);
                self.video_codec = Some(codec);
                Ok(Some(FlvEvent::VideoConfig {
                    codec,
                    resolution: self.resolution,
                    decoder_config: &self.video_decoder_config,
                }))
            }
            1 => {
                // CodedFrames (carries 3-byte SI24 CompositionTime for AVC/HEVC)
                if data.len() < 8 {
                    return Ok(None);
                }
                let cts_ms = read_si24(&data[5..8]);
                match codec {
                    VideoCodec::H264 => self.convert_avc_nalus(&data[8..], dts_ms, cts_ms, is_keyframe_hdr),
                    VideoCodec::Hevc => self.convert_hevc_nalus(&data[8..], dts_ms, cts_ms, is_keyframe_hdr),
                }
            }
            3 => {
                // CodedFramesX (CTS = 0, no 3-byte CTS field)
                match codec {
                    VideoCodec::H264 => self.convert_avc_nalus(&data[5..], dts_ms, 0, is_keyframe_hdr),
                    VideoCodec::Hevc => self.convert_hevc_nalus(&data[5..], dts_ms, 0, is_keyframe_hdr),
                }
            }
            2 | 5 => Ok(None), // SequenceEnd / Metadata
            _ => Ok(None),
        }
    }

    fn parse_avc_decoder_config(&mut self, cfg: &[u8]) -> Result<()> {
        if cfg.len() < 7 {
            return Err(TransmuxError::Parse("truncated AVCDecoderConfigurationRecord".into()));
        }
        self.nal_length_size = usize::from((cfg[4] & 0x03) + 1);
        let num_sps = usize::from(cfg[5] & 0x1F);
        let mut pos = 6usize;

        self.sps.clear();
        for _ in 0..num_sps {
            if pos + 2 > cfg.len() {
                return Err(TransmuxError::Parse("truncated SPS length in AVC config".into()));
            }
            let len = usize::from(u16::from_be_bytes([cfg[pos], cfg[pos + 1]]));
            pos += 2;
            if pos + len > cfg.len() {
                return Err(TransmuxError::Parse("truncated SPS payload in AVC config".into()));
            }
            if len > 0 {
                self.sps.push(cfg[pos..pos + len].to_vec());
            }
            pos += len;
        }

        if pos >= cfg.len() {
            return Err(TransmuxError::Parse("missing PPS count in AVC config".into()));
        }
        let num_pps = usize::from(cfg[pos]);
        pos += 1;

        self.pps.clear();
        for _ in 0..num_pps {
            if pos + 2 > cfg.len() {
                return Err(TransmuxError::Parse("truncated PPS length in AVC config".into()));
            }
            let len = usize::from(u16::from_be_bytes([cfg[pos], cfg[pos + 1]]));
            pos += 2;
            if pos + len > cfg.len() {
                return Err(TransmuxError::Parse("truncated PPS payload in AVC config".into()));
            }
            if len > 0 {
                self.pps.push(cfg[pos..pos + len].to_vec());
            }
            pos += len;
        }
        if let Some(dims) = self.sps.iter().find_map(|s| parse_h264_sps_dimensions(s)) {
            self.resolution = Some(dims);
        }
        Ok(())
    }

    fn parse_hevc_decoder_config(&mut self, cfg: &[u8]) -> Result<()> {
        if cfg.len() < 23 {
            return Err(TransmuxError::Parse("truncated HEVCDecoderConfigurationRecord".into()));
        }
        self.nal_length_size = usize::from((cfg[21] & 0x03) + 1);
        let num_arrays = usize::from(cfg[22]);
        let mut pos = 23usize;

        self.vps.clear();
        self.sps.clear();
        self.pps.clear();

        for _ in 0..num_arrays {
            if pos + 3 > cfg.len() {
                break;
            }
            let nal_type = cfg[pos] & 0x3F;
            let num_nalus = usize::from(u16::from_be_bytes([cfg[pos + 1], cfg[pos + 2]]));
            pos += 3;
            for _ in 0..num_nalus {
                if pos + 2 > cfg.len() {
                    break;
                }
                let len = usize::from(u16::from_be_bytes([cfg[pos], cfg[pos + 1]]));
                pos += 2;
                if pos + len > cfg.len() {
                    break;
                }
                let nal = cfg[pos..pos + len].to_vec();
                match nal_type {
                    32 => self.vps.push(nal),
                    33 => self.sps.push(nal),
                    34 => self.pps.push(nal),
                    _ => {}
                }
                pos += len;
            }
        }
        if let Some(dims) = self.sps.iter().find_map(|s| parse_hevc_sps_dimensions(s)) {
            self.resolution = Some(dims);
        }
        Ok(())
    }

    fn convert_avc_nalus(
        &mut self,
        payload: &[u8],
        dts_ms: i64,
        cts_ms: i64,
        is_keyframe_hdr: bool,
    ) -> Result<Option<FlvEvent<'_>>> {
        let len_size = self.nal_length_size;
        let mut pos = 0usize;
        let mut nal_slices: Vec<&[u8]> = Vec::with_capacity(8);
        let mut has_aud = false;
        let mut has_sps = false;
        let mut has_pps = false;
        let mut has_idr = false;

        while pos + len_size <= payload.len() {
            let nal_len = read_be_uint(&payload[pos..pos + len_size]);
            pos += len_size;
            if nal_len == 0 {
                continue;
            }
            if pos + nal_len > payload.len() {
                break;
            }
            let nal = &payload[pos..pos + nal_len];
            pos += nal_len;

            let nal_type = nal[0] & 0x1F;
            match nal_type {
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
                5 => has_idr = true,
                _ => {}
            }
            nal_slices.push(nal);
        }

        if nal_slices.is_empty() {
            return Ok(None);
        }

        let is_keyframe = is_keyframe_hdr || has_idr;
        self.frame_scratch.clear();

        if !has_aud {
            self.frame_scratch.extend_from_slice(&H264_AUD);
        }
        if is_keyframe {
            if !has_sps {
                for s in &self.sps {
                    self.frame_scratch.extend_from_slice(&ANNEX_B_START_CODE);
                    self.frame_scratch.extend_from_slice(s);
                }
            }
            if !has_pps {
                for p in &self.pps {
                    self.frame_scratch.extend_from_slice(&ANNEX_B_START_CODE);
                    self.frame_scratch.extend_from_slice(p);
                }
            }
        }
        for nal in nal_slices {
            self.frame_scratch.extend_from_slice(&ANNEX_B_START_CODE);
            self.frame_scratch.extend_from_slice(nal);
        }

        let dts_90k = dts_ms * 90;
        let pts_90k = (dts_ms + cts_ms) * 90;

        Ok(Some(FlvEvent::VideoFrame {
            codec: VideoCodec::H264,
            annex_b: &self.frame_scratch,
            pts_90k,
            dts_90k,
            is_keyframe,
        }))
    }

    fn convert_hevc_nalus(
        &mut self,
        payload: &[u8],
        dts_ms: i64,
        cts_ms: i64,
        is_keyframe_hdr: bool,
    ) -> Result<Option<FlvEvent<'_>>> {
        let len_size = self.nal_length_size;
        let mut pos = 0usize;
        let mut nal_slices: Vec<&[u8]> = Vec::with_capacity(8);
        let mut has_aud = false;
        let mut has_vps = false;
        let mut has_sps = false;
        let mut has_pps = false;
        let mut has_irap = false;

        while pos + len_size <= payload.len() {
            let nal_len = read_be_uint(&payload[pos..pos + len_size]);
            pos += len_size;
            if nal_len == 0 {
                continue;
            }
            if pos + nal_len > payload.len() {
                break;
            }
            let nal = &payload[pos..pos + nal_len];
            pos += nal_len;
            if nal.len() < 2 {
                continue;
            }
            let nal_type = (nal[0] >> 1) & 0x3F;
            match nal_type {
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
                16..=21 => has_irap = true,
                _ => {}
            }
            nal_slices.push(nal);
        }

        if nal_slices.is_empty() {
            return Ok(None);
        }

        let is_keyframe = is_keyframe_hdr || has_irap;
        self.frame_scratch.clear();

        if !has_aud {
            self.frame_scratch.extend_from_slice(&HEVC_AUD);
        }
        if is_keyframe {
            if !has_vps {
                for v in &self.vps {
                    self.frame_scratch.extend_from_slice(&ANNEX_B_START_CODE);
                    self.frame_scratch.extend_from_slice(v);
                }
            }
            if !has_sps {
                for s in &self.sps {
                    self.frame_scratch.extend_from_slice(&ANNEX_B_START_CODE);
                    self.frame_scratch.extend_from_slice(s);
                }
            }
            if !has_pps {
                for p in &self.pps {
                    self.frame_scratch.extend_from_slice(&ANNEX_B_START_CODE);
                    self.frame_scratch.extend_from_slice(p);
                }
            }
        }
        for nal in nal_slices {
            self.frame_scratch.extend_from_slice(&ANNEX_B_START_CODE);
            self.frame_scratch.extend_from_slice(nal);
        }

        let dts_90k = dts_ms * 90;
        let pts_90k = (dts_ms + cts_ms) * 90;

        Ok(Some(FlvEvent::VideoFrame {
            codec: VideoCodec::Hevc,
            annex_b: &self.frame_scratch,
            pts_90k,
            dts_90k,
            is_keyframe,
        }))
    }
}

/// Read signed 24-bit big-endian integer (FLV CompositionTime).
#[inline]
fn read_si24(b: &[u8]) -> i64 {
    let raw = ((i32::from(b[0])) << 16) | ((i32::from(b[1])) << 8) | i32::from(b[2]);
    let signed = if (raw & 0x0080_0000) != 0 {
        raw | !0x00FF_FFFF
    } else {
        raw
    };
    i64::from(signed)
}

#[inline]
fn read_be_uint(b: &[u8]) -> usize {
    let mut val = 0usize;
    for &byte in b {
        val = (val << 8) | usize::from(byte);
    }
    val
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_flv_tag(tag_type: u8, ts_ms: u32, payload: &[u8]) -> Vec<u8> {
        let len = payload.len();
        let mut out = Vec::with_capacity(11 + len + 4);
        out.push(tag_type);
        out.push(((len >> 16) & 0xFF) as u8);
        out.push(((len >> 8) & 0xFF) as u8);
        out.push((len & 0xFF) as u8);
        out.push(((ts_ms >> 16) & 0xFF) as u8);
        out.push(((ts_ms >> 8) & 0xFF) as u8);
        out.push((ts_ms & 0xFF) as u8);
        out.push(((ts_ms >> 24) & 0xFF) as u8);
        out.extend_from_slice(&[0, 0, 0]); // StreamID
        out.extend_from_slice(payload);
        let prev_size = (11 + len) as u32;
        out.extend_from_slice(&prev_size.to_be_bytes());
        out
    }

    #[derive(Debug)]
    enum OwnedFlvEvent {
        VideoConfig,
        AudioConfig,
        VideoFrame {
            codec: VideoCodec,
            annex_b: Vec<u8>,
            pts_90k: i64,
            dts_90k: i64,
            is_keyframe: bool,
        },
        AudioFrame {
            adts: Vec<u8>,
            pts_90k: i64,
        },
    }

    fn into_owned(ev: FlvEvent<'_>) -> OwnedFlvEvent {
        match ev {
            FlvEvent::VideoConfig { .. } => OwnedFlvEvent::VideoConfig,
            FlvEvent::AudioConfig { .. } => OwnedFlvEvent::AudioConfig,
            FlvEvent::VideoFrame {
                codec,
                annex_b,
                pts_90k,
                dts_90k,
                is_keyframe,
            } => OwnedFlvEvent::VideoFrame {
                codec,
                annex_b: annex_b.to_vec(),
                pts_90k,
                dts_90k,
                is_keyframe,
            },
            FlvEvent::AudioFrame { adts, pts_90k } => OwnedFlvEvent::AudioFrame {
                adts: adts.to_vec(),
                pts_90k,
            },
        }
    }

    #[test]
    fn demuxer_parses_avc_and_aac_across_fragmented_chunks() {
        let mut stream = Vec::new();
        stream.extend_from_slice(b"FLV\x01\x05\x00\x00\x00\x09\x00\x00\x00\x00");

        // AVC Sequence Header (minimal SPS + PPS)
        let avc_cfg = vec![
            0x17, 0x00, 0x00, 0x00, 0x00, // keyframe, AVC, seq header, cts=0
            0x01, 0x64, 0x00, 0x1F, 0xFF, // version, profile, compat, level, lenSize=4
            0xE1, 0x00, 0x04, 0x67, 0x64, 0x00, 0x1F, // 1 SPS
            0x01, 0x00, 0x02, 0x68, 0xEE, // 1 PPS
        ];
        stream.extend_from_slice(&build_flv_tag(9, 0, &avc_cfg));

        // AAC Sequence Header (44100 Hz stereo LC: AOT=2, freqIdx=4, ch=2 -> 0x12 0x10)
        stream.extend_from_slice(&build_flv_tag(8, 0, &[0xAF, 0x00, 0x12, 0x10]));

        // AVC IDR frame with CTS = 33ms
        let mut avc_idr = vec![0x17, 0x01, 0x00, 0x00, 0x21];
        avc_idr.extend_from_slice(&3u32.to_be_bytes());
        avc_idr.extend_from_slice(&[0x65, 0x88, 0x84]);
        stream.extend_from_slice(&build_flv_tag(9, 100, &avc_idr));

        // Raw AAC frame
        stream.extend_from_slice(&build_flv_tag(8, 100, &[0xAF, 0x01, 0xDE, 0xAD, 0xBE, 0xEF]));

        let mut demux = FlvDemuxer::new();
        let mut events = Vec::new();
        // Feed 7 bytes at a time to verify streaming reassembly
        for chunk in stream.chunks(7) {
            demux
                .push_bytes(chunk, |ev| {
                    events.push(into_owned(ev));
                    Ok(())
                })
                .expect("push chunk");
        }

        assert_eq!(events.len(), 4);
        match &events[2] {
            OwnedFlvEvent::VideoFrame {
                codec,
                annex_b,
                pts_90k,
                dts_90k,
                is_keyframe,
            } => {
                assert_eq!(*codec, VideoCodec::H264);
                assert!(*is_keyframe);
                assert_eq!(*dts_90k, 100 * 90);
                assert_eq!(*pts_90k, 133 * 90);
                // Must start with AUD + SPS + PPS + IDR
                assert!(annex_b.starts_with(&H264_AUD));
                assert!(annex_b.windows(4).any(|w| w == [0x67, 0x64, 0x00, 0x1F]));
                assert!(annex_b.windows(2).any(|w| w == [0x68, 0xEE]));
            }
            other => panic!("expected VideoFrame, got {other:?}"),
        }
        match &events[3] {
            OwnedFlvEvent::AudioFrame { adts, pts_90k } => {
                assert_eq!(*pts_90k, 100 * 90);
                assert_eq!(adts.len(), 7 + 4);
                assert_eq!(adts[0], 0xFF);
                assert_eq!(adts[1] & 0xF0, 0xF0);
            }
            other => panic!("expected AudioFrame, got {other:?}"),
        }
    }

    #[test]
    fn si24_sign_extends_negative_cts() {
        assert_eq!(read_si24(&[0xFF, 0xFF, 0xDF]), -33);
        assert_eq!(read_si24(&[0x00, 0x00, 0x21]), 33);
    }

    fn build_minimal_hevc_config() -> Vec<u8> {
        let mut cfg = vec![0u8; 23];
        cfg[21] = 0xFF; // lengthSizeMinusOne = 3 -> 4-byte NALU lengths
        cfg[22] = 3; // 3 arrays: VPS(32), SPS(33), PPS(34)
        for (nal_type, payload) in [
            (32u8, [0x40u8, 0x01, 0x0C, 0x01].as_slice()),
            (33u8, [0x42u8, 0x01, 0x01, 0x01].as_slice()),
            (34u8, [0x44u8, 0x01, 0xC1, 0x73].as_slice()),
        ] {
            cfg.push(nal_type);
            cfg.extend_from_slice(&1u16.to_be_bytes());
            cfg.extend_from_slice(&(payload.len() as u16).to_be_bytes());
            cfg.extend_from_slice(payload);
        }
        cfg
    }

    #[test]
    fn demuxer_supports_china_cdn_legacy_hevc_codec_id_12_and_enhanced_hvc1() {
        let hevc_cfg = build_minimal_hevc_config();

        // 1) Legacy China-CDN FLV HEVC (CodecID = 12)
        let mut legacy = Vec::new();
        legacy.extend_from_slice(b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00");
        let mut seq_tag = vec![0x1C, 0x00, 0x00, 0x00, 0x00]; // keyframe, CodecID=12, seq hdr
        seq_tag.extend_from_slice(&hevc_cfg);
        legacy.extend_from_slice(&build_flv_tag(9, 0, &seq_tag));

        let mut idr_tag = vec![0x1C, 0x01, 0x00, 0x00, 0x28]; // cts = 40ms
        idr_tag.extend_from_slice(&4u32.to_be_bytes());
        idr_tag.extend_from_slice(&[0x26, 0x01, 0xAF, 0x08]); // NAL type 19 (IDR_W_RADL)
        legacy.extend_from_slice(&build_flv_tag(9, 1000, &idr_tag));

        let mut d1 = FlvDemuxer::new();
        let mut ev1 = Vec::new();
        d1.push_bytes(&legacy, |e| {
            ev1.push(into_owned(e));
            Ok(())
        })
        .expect("legacy hevc");
        assert_eq!(ev1.len(), 2);
        match &ev1[1] {
            OwnedFlvEvent::VideoFrame {
                codec,
                annex_b,
                pts_90k,
                dts_90k,
                is_keyframe,
            } => {
                assert_eq!(*codec, VideoCodec::Hevc);
                assert!(*is_keyframe);
                assert_eq!((*dts_90k, *pts_90k), (1000 * 90, 1040 * 90));
                assert!(annex_b.starts_with(&HEVC_AUD));
                assert!(annex_b.windows(4).any(|w| w == [0x40, 0x01, 0x0C, 0x01]));
                assert!(annex_b.windows(4).any(|w| w == [0x42, 0x01, 0x01, 0x01]));
                assert!(annex_b.windows(4).any(|w| w == [0x44, 0x01, 0xC1, 0x73]));
            }
            other => panic!("expected HEVC frame, got {other:?}"),
        }

        // 2) Enhanced FLV (IsExHeader=1, FourCC='hvc1', CodedFramesX PacketType=3)
        let mut enhanced = Vec::new();
        enhanced.extend_from_slice(b"FLV\x01\x01\x00\x00\x00\x09\x00\x00\x00\x00");
        let mut ex_seq = vec![0x90]; // IsExHeader=1, FrameType=1 (keyframe), PacketType=0 (SequenceStart)
        ex_seq.extend_from_slice(b"hvc1");
        ex_seq.extend_from_slice(&hevc_cfg);
        enhanced.extend_from_slice(&build_flv_tag(9, 0, &ex_seq));

        let mut ex_frame = vec![0x93]; // IsExHeader=1, FrameType=1, PacketType=3 (CodedFramesX, cts=0)
        ex_frame.extend_from_slice(b"hvc1");
        ex_frame.extend_from_slice(&4u32.to_be_bytes());
        ex_frame.extend_from_slice(&[0x28, 0x01, 0xBB, 0xCC]); // NAL type 20 (IDR_N_LP)
        enhanced.extend_from_slice(&build_flv_tag(9, 2000, &ex_frame));

        let mut d2 = FlvDemuxer::new();
        let mut ev2 = Vec::new();
        d2.push_bytes(&enhanced, |e| {
            ev2.push(into_owned(e));
            Ok(())
        })
        .expect("enhanced hevc");
        assert_eq!(ev2.len(), 2);
        match &ev2[1] {
            OwnedFlvEvent::VideoFrame {
                codec,
                pts_90k,
                dts_90k,
                is_keyframe,
                ..
            } => {
                assert_eq!(*codec, VideoCodec::Hevc);
                assert!(*is_keyframe);
                assert_eq!((*dts_90k, *pts_90k), (2000 * 90, 2000 * 90));
            }
            other => panic!("expected Enhanced HEVC frame, got {other:?}"),
        }
    }
}
