//! Pure safe-Rust ISO/IEC 14496-12 / 14496-15 / 23000-19 CMAF fMP4 muxer.
//!
//! Produces browser-MSE & Safari-HLS-v7 compliant initialization segments (`init.mp4`)
//! and independent keyframe-aligned media fragments (`seg_XXXXX.m4s`) supporting:
//! - H.264 / AVC (`avc1` + `avcC`, 4-byte length-prefixed NALUs, signed B-frame CTS via `trun` v1)
//! - HEVC / H.265 (`hvc1` + `hvcC`, 4-byte length-prefixed NALUs, signed B-frame CTS via `trun` v1)
//! - AAC Audio (`mp4a` + `esds`, sample-rate timescale for drift-free 1024-sample framing)

use crate::mpegts::VideoCodec;
use crate::sps::{parse_h264_sps_dimensions, parse_hevc_sps_dimensions};

pub const VIDEO_TIMESCALE: u32 = 90_000;

const AAC_SAMPLE_RATES: [u32; 13] = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
    7_350,
];

/// Output container format for HLS segments.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ContainerFormat {
    #[default]
    Ts,
    Fmp4,
}

impl ContainerFormat {
    #[must_use]
    pub fn from_opt_str(raw: Option<&str>) -> Self {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("fmp4" | "cmaf" | "m4s") => Self::Fmp4,
            _ => Self::Ts,
        }
    }

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ts => "ts",
            Self::Fmp4 => "fmp4",
        }
    }

    #[must_use]
    pub const fn segment_ext(self) -> &'static str {
        match self {
            Self::Ts => "ts",
            Self::Fmp4 => "m4s",
        }
    }
}

/// Video track descriptor used to emit `moov/trak(vide)` inside `init.mp4`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoTrackConfig {
    pub codec: VideoCodec,
    pub width: u16,
    pub height: u16,
    /// Raw `AVCDecoderConfigurationRecord` (`avcC`) or `HEVCDecoderConfigurationRecord` (`hvcC`)
    /// normalized so `lengthSizeMinusOne == 3` (4-byte big-endian NALU lengths).
    pub decoder_config: Vec<u8>,
}

/// Audio track descriptor used to emit `moov/trak(soun)` inside `init.mp4`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioTrackConfig {
    pub sample_rate: u32,
    pub channels: u16,
    pub audio_specific_config: Vec<u8>,
}

/// Metadata for one video sample stored contiguously in a fragment's `mdat`.
#[derive(Debug, Clone, Copy)]
pub struct VideoSampleEntry {
    pub dts_90k: i64,
    pub pts_90k: i64,
    pub size: u32,
    pub is_keyframe: bool,
}

/// Metadata for one AAC audio sample stored contiguously in a fragment's `mdat`.
#[derive(Debug, Clone, Copy)]
pub struct AudioSampleEntry {
    pub duration_ticks: u32,
    pub size: u32,
}

/// Normalize an existing FLV `AVCDecoderConfigurationRecord` so NALU length size is 4 bytes.
#[must_use]
pub fn normalize_avcc(raw: &[u8]) -> Option<Vec<u8>> {
    if raw.len() < 7 {
        return None;
    }
    let mut cfg = raw.to_vec();
    cfg[4] = (cfg[4] & 0xFC) | 0x03; // lengthSizeMinusOne = 3 (4 bytes)
    Some(cfg)
}

/// Normalize an existing FLV `HEVCDecoderConfigurationRecord` so NALU length size is 4 bytes.
#[must_use]
pub fn normalize_hvcc(raw: &[u8]) -> Option<Vec<u8>> {
    if raw.len() < 23 {
        return None;
    }
    let mut cfg = raw.to_vec();
    cfg[21] = (cfg[21] & 0xFC) | 0x03; // lengthSizeMinusOne = 3 (4 bytes)
    Some(cfg)
}

/// Synthesize a compliant `AVCDecoderConfigurationRecord` (`avcC`) from raw H.264 SPS & PPS NALUs.
#[must_use]
pub fn build_avcc_from_sps_pps(sps_list: &[Vec<u8>], pps_list: &[Vec<u8>]) -> Option<Vec<u8>> {
    let first_sps = sps_list.first()?;
    if first_sps.len() < 4 || pps_list.is_empty() {
        return None;
    }
    let sps_count = sps_list.len().min(31);
    let pps_count = pps_list.len().min(255);

    let mut out = Vec::with_capacity(64);
    out.push(0x01); // configurationVersion
    out.push(first_sps[1]); // AVCProfileIndication
    out.push(first_sps[2]); // profile_compatibility
    out.push(first_sps[3]); // AVCLevelIndication
    out.push(0xFF); // reserved(6='111111') + lengthSizeMinusOne(2='11' => 4 bytes)
    out.push(0xE0 | (sps_count as u8));
    for sps in sps_list.iter().take(sps_count) {
        let len = u16::try_from(sps.len()).ok()?;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(sps);
    }
    out.push(pps_count as u8);
    for pps in pps_list.iter().take(pps_count) {
        let len = u16::try_from(pps.len()).ok()?;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(pps);
    }
    Some(out)
}

/// Unescape RBSP bytes (`00 00 03 xx -> 00 00 xx`) up to `max_out` bytes for HEVC `hvcC` header extraction.
fn unescape_rbsp_prefix(src: &[u8], max_out: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len().min(max_out));
    let mut zeros = 0usize;
    for &b in src {
        if zeros >= 2 && b == 0x03 {
            zeros = 0;
            continue;
        }
        out.push(b);
        if out.len() >= max_out {
            break;
        }
        if b == 0x00 {
            zeros += 1;
        } else {
            zeros = 0;
        }
    }
    out
}

/// Synthesize a compliant `HEVCDecoderConfigurationRecord` (`hvcC`) from raw HEVC VPS/SPS/PPS NALUs.
#[must_use]
pub fn build_hvcc_from_vps_sps_pps(
    vps_list: &[Vec<u8>],
    sps_list: &[Vec<u8>],
    pps_list: &[Vec<u8>],
) -> Option<Vec<u8>> {
    let first_sps = sps_list.first()?;
    if first_sps.len() < 15 || pps_list.is_empty() {
        return None;
    }
    // Extract general_profile_tier_level directly from SPS RBSP bytes [1..13].
    let rbsp = unescape_rbsp_prefix(&first_sps[2..], 32);
    if rbsp.len() < 13 {
        return None;
    }

    let mut arrays: Vec<(u8, &[Vec<u8>])> = Vec::with_capacity(3);
    if !vps_list.is_empty() {
        arrays.push((32, vps_list));
    }
    arrays.push((33, sps_list));
    arrays.push((34, pps_list));

    let mut out = Vec::with_capacity(96);
    out.push(0x01); // configurationVersion = 1
    out.push(rbsp[1]); // general_profile_space(2) | general_tier_flag(1) | general_profile_idc(5)
    out.extend_from_slice(&rbsp[2..6]); // general_profile_compatibility_flags (32 bits)
    out.extend_from_slice(&rbsp[6..12]); // general_constraint_indicator_flags (48 bits)
    out.push(rbsp[12]); // general_level_idc (8 bits)
    out.extend_from_slice(&[0xF0, 0x00]); // reserved(4) + min_spatial_segmentation_idc(12)
    out.push(0xFC); // reserved(6) + parallelismType(2)
    out.push(0xFD); // reserved(6) + chromaFormat(2 = 4:2:0)
    out.push(0xF8); // reserved(5) + bitDepthLumaMinus8(3 = 0)
    out.push(0xF8); // reserved(5) + bitDepthChromaMinus8(3 = 0)
    out.extend_from_slice(&[0x00, 0x00]); // avgFrameRate = 0
    // constantFrameRate(2)=0, numTemporalLayers(3)=1, temporalIdNested(1)=1, lengthSizeMinusOne(2)=3
    out.push(0x0F);
    out.push(arrays.len() as u8);

    for (nal_type, nalus) in arrays {
        out.push(0x80 | (nal_type & 0x3F)); // array_completeness=1
        let count = u16::try_from(nalus.len()).ok()?;
        out.extend_from_slice(&count.to_be_bytes());
        for nal in nalus {
            let len = u16::try_from(nal.len()).ok()?;
            out.extend_from_slice(&len.to_be_bytes());
            out.extend_from_slice(nal);
        }
    }
    Some(out)
}

/// Parse `AudioSpecificConfig` bytes into [`AudioTrackConfig`].
#[must_use]
pub fn parse_audio_specific_config(asc: &[u8]) -> Option<AudioTrackConfig> {
    if asc.len() < 2 {
        return None;
    }
    let aot = (asc[0] >> 3) & 0x1F;
    let (freq_idx, chan_cfg) = if aot == 31 {
        if asc.len() < 3 {
            return None;
        }
        (
            ((asc[1] >> 1) & 0x0F) as usize,
            (((asc[1] & 0x01) << 3) | ((asc[2] >> 5) & 0x07)) as u16,
        )
    } else {
        (
            (((asc[0] & 0x07) << 1) | ((asc[1] >> 7) & 0x01)) as usize,
            ((asc[1] >> 3) & 0x0F) as u16,
        )
    };
    let sample_rate = *AAC_SAMPLE_RATES.get(freq_idx)?;
    let channels = match chan_cfg {
        0 => 2,
        1..=6 => chan_cfg,
        7 => 8,
        _ => 2,
    };
    Some(AudioTrackConfig {
        sample_rate,
        channels,
        audio_specific_config: asc.to_vec(),
    })
}

/// Parse one or more concatenated ADTS AAC frames, returning `(AudioTrackConfig, raw_aac_payload)` pairs.
#[must_use]
pub fn split_adts_frames(adts: &[u8]) -> Vec<(AudioTrackConfig, &[u8])> {
    let mut frames = Vec::new();
    let mut pos = 0usize;
    while pos + 7 <= adts.len() {
        if adts[pos] != 0xFF || (adts[pos + 1] & 0xF0) != 0xF0 {
            pos += 1;
            continue;
        }
        let protection_absent = (adts[pos + 1] & 0x01) != 0;
        let hdr_len = if protection_absent { 7 } else { 9 };
        let frame_len = ((usize::from(adts[pos + 3] & 0x03)) << 11)
            | (usize::from(adts[pos + 4]) << 3)
            | (usize::from(adts[pos + 5] >> 5) & 0x07);
        if frame_len < hdr_len || pos + frame_len > adts.len() {
            break;
        }
        let aot = ((adts[pos + 2] >> 6) & 0x03) + 1; // ADTS profile + 1 -> AudioObjectType
        let freq_idx = (adts[pos + 2] >> 2) & 0x0F;
        let chan_cfg = ((adts[pos + 2] & 0x01) << 2) | ((adts[pos + 3] >> 6) & 0x03);
        let asc = [
            (aot << 3) | (freq_idx >> 1),
            ((freq_idx & 0x01) << 7) | (chan_cfg << 3),
        ];
        if let Some(cfg) = parse_audio_specific_config(&asc) {
            let payload = &adts[pos + hdr_len..pos + frame_len];
            if !payload.is_empty() {
                frames.push((cfg, payload));
            }
        }
        pos += frame_len;
    }
    frames
}

/// Parameter sets extracted inline from an Annex-B video access unit.
#[derive(Debug, Default)]
pub struct ExtractedParamSets {
    pub vps: Vec<Vec<u8>>,
    pub sps: Vec<Vec<u8>>,
    pub pps: Vec<Vec<u8>>,
    pub dimensions: Option<(u32, u32)>,
}

/// Convert an Annex-B video access unit into 4-byte length-prefixed AVCC/HVCC NALUs appended to `out`.
///
/// Strips AUD and parameter-set NALUs (`SPS`/`PPS`/`VPS`) so `avc1`/`hvc1` samples conform
/// strictly to ISO/IEC 14496-15 for Safari, Edge, Chrome MSE, and FFmpeg.
/// Returns `(bytes_written, extracted_param_sets)`.
pub fn annex_b_to_length_prefixed(
    codec: VideoCodec,
    annex_b: &[u8],
    out: &mut Vec<u8>,
) -> (usize, ExtractedParamSets) {
    let before = out.len();
    let mut params = ExtractedParamSets::default();
    let len = annex_b.len();
    let mut i = 0usize;
    let mut nal_start: Option<usize> = None;

    let mut handle_nal = |nal: &[u8]| {
        if nal.is_empty() {
            return;
        }
        match codec {
            VideoCodec::H264 => {
                let nal_type = nal[0] & 0x1F;
                match nal_type {
                    7 => {
                        if params.dimensions.is_none() {
                            params.dimensions = parse_h264_sps_dimensions(nal);
                        }
                        params.sps.push(nal.to_vec());
                        return;
                    }
                    8 => {
                        params.pps.push(nal.to_vec());
                        return;
                    }
                    9 => return, // AUD
                    _ => {}
                }
            }
            VideoCodec::Hevc => {
                if nal.len() < 2 {
                    return;
                }
                let nal_type = (nal[0] >> 1) & 0x3F;
                match nal_type {
                    32 => {
                        params.vps.push(nal.to_vec());
                        return;
                    }
                    33 => {
                        if params.dimensions.is_none() {
                            params.dimensions = parse_hevc_sps_dimensions(nal);
                        }
                        params.sps.push(nal.to_vec());
                        return;
                    }
                    34 => {
                        params.pps.push(nal.to_vec());
                        return;
                    }
                    35 => return, // AUD
                    _ => {}
                }
            }
        }
        if let Ok(nal_len) = u32::try_from(nal.len()) {
            out.extend_from_slice(&nal_len.to_be_bytes());
            out.extend_from_slice(nal);
        }
    };

    while i < len {
        if i + 2 < len
            && annex_b[i] == 0x00
            && annex_b[i + 1] == 0x00
            && (annex_b[i + 2] == 0x01
                || (i + 3 < len && annex_b[i + 2] == 0x00 && annex_b[i + 3] == 0x01))
        {
            let sc_len = if annex_b[i + 2] == 0x01 { 3 } else { 4 };
            if let Some(start) = nal_start {
                if i > start {
                    handle_nal(&annex_b[start..i]);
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
            handle_nal(&annex_b[start..len]);
        }
    }

    (out.len() - before, params)
}

fn write_box(out: &mut Vec<u8>, fourcc: &[u8; 4], body: impl FnOnce(&mut Vec<u8>)) {
    let start = out.len();
    out.extend_from_slice(&0u32.to_be_bytes());
    out.extend_from_slice(fourcc);
    body(out);
    let size = (out.len() - start) as u32;
    out[start..start + 4].copy_from_slice(&size.to_be_bytes());
}

fn write_full_box(
    out: &mut Vec<u8>,
    fourcc: &[u8; 4],
    version: u8,
    flags: u32,
    body: impl FnOnce(&mut Vec<u8>),
) {
    write_box(out, fourcc, |b| {
        b.push(version);
        b.push(((flags >> 16) & 0xFF) as u8);
        b.push(((flags >> 8) & 0xFF) as u8);
        b.push((flags & 0xFF) as u8);
        body(b);
    });
}

fn write_unity_matrix(b: &mut Vec<u8>) {
    b.extend_from_slice(&0x0001_0000u32.to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes());
    b.extend_from_slice(&0x0001_0000u32.to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes());
    b.extend_from_slice(&0u32.to_be_bytes());
    b.extend_from_slice(&0x4000_0000u32.to_be_bytes());
}

fn write_dinf(b: &mut Vec<u8>) {
    write_box(b, b"dinf", |dinf| {
        write_full_box(dinf, b"dref", 0, 0, |dref| {
            dref.extend_from_slice(&1u32.to_be_bytes()); // entry_count = 1
            write_full_box(dref, b"url ", 0, 1, |_| {}); // self-contained
        });
    });
}

fn write_empty_sample_tables(stbl: &mut Vec<u8>) {
    write_full_box(stbl, b"stts", 0, 0, |b| {
        b.extend_from_slice(&0u32.to_be_bytes());
    });
    write_full_box(stbl, b"stsc", 0, 0, |b| {
        b.extend_from_slice(&0u32.to_be_bytes());
    });
    write_full_box(stbl, b"stsz", 0, 0, |b| {
        b.extend_from_slice(&0u32.to_be_bytes());
        b.extend_from_slice(&0u32.to_be_bytes());
    });
    write_full_box(stbl, b"stco", 0, 0, |b| {
        b.extend_from_slice(&0u32.to_be_bytes());
    });
}

fn write_esds_box(out: &mut Vec<u8>, asc: &[u8]) {
    write_full_box(out, b"esds", 0, 0, |b| {
        let dsi_len = asc.len().min(127);
        let dcd_payload_len = 13 + 2 + dsi_len;
        let esd_payload_len = 3 + (2 + dcd_payload_len) + 3;

        // ES_Descriptor (tag 0x03)
        b.push(0x03);
        b.push(esd_payload_len as u8);
        b.extend_from_slice(&2u16.to_be_bytes()); // ES_ID = 2 (audio track)
        b.push(0x00); // flags

        // DecoderConfigDescriptor (tag 0x04)
        b.push(0x04);
        b.push(dcd_payload_len as u8);
        b.push(0x40); // objectTypeIndication = MPEG-4 Audio (ISO/IEC 14496-3)
        b.push(0x15); // streamType = 0x05 (audio) << 2 | reserved(1)
        b.extend_from_slice(&[0x00, 0x00, 0x00]); // bufferSizeDB
        b.extend_from_slice(&128_000u32.to_be_bytes()); // maxBitrate
        b.extend_from_slice(&128_000u32.to_be_bytes()); // avgBitrate

        // DecoderSpecificInfo (tag 0x05)
        b.push(0x05);
        b.push(dsi_len as u8);
        b.extend_from_slice(&asc[..dsi_len]);

        // SLConfigDescriptor (tag 0x06)
        b.push(0x06);
        b.push(0x01);
        b.push(0x02);
    });
}

/// Build a CMAF / HLS-v7 compliant `init.mp4` (`ftyp` + `moov`) initialization segment.
#[must_use]
pub fn build_init_segment(
    video: Option<&VideoTrackConfig>,
    audio: Option<&AudioTrackConfig>,
) -> Vec<u8> {
    let mut out = Vec::with_capacity(1024);

    // ftyp
    write_box(&mut out, b"ftyp", |b| {
        b.extend_from_slice(b"isom");
        b.extend_from_slice(&0x0000_0200u32.to_be_bytes());
        b.extend_from_slice(b"isom");
        b.extend_from_slice(b"iso6");
        b.extend_from_slice(b"cmfc");
        b.extend_from_slice(b"mp41");
    });

    // moov
    write_box(&mut out, b"moov", |moov| {
        // mvhd
        write_full_box(moov, b"mvhd", 0, 0, |b| {
            b.extend_from_slice(&0u32.to_be_bytes()); // creation_time
            b.extend_from_slice(&0u32.to_be_bytes()); // modification_time
            b.extend_from_slice(&VIDEO_TIMESCALE.to_be_bytes());
            b.extend_from_slice(&0u32.to_be_bytes()); // duration (fragmented)
            b.extend_from_slice(&0x0001_0000u32.to_be_bytes()); // rate = 1.0
            b.extend_from_slice(&0x0100u16.to_be_bytes()); // volume = 1.0
            b.extend_from_slice(&[0u8; 10]); // reserved
            write_unity_matrix(b);
            b.extend_from_slice(&[0u8; 24]); // pre_defined
            b.extend_from_slice(&3u32.to_be_bytes()); // next_track_ID
        });

        // Video trak (track_ID = 1)
        if let Some(v) = video {
            write_box(moov, b"trak", |trak| {
                write_full_box(trak, b"tkhd", 0, 0x0000_0003, |b| {
                    b.extend_from_slice(&0u32.to_be_bytes()); // creation_time
                    b.extend_from_slice(&0u32.to_be_bytes()); // modification_time
                    b.extend_from_slice(&1u32.to_be_bytes()); // track_ID = 1
                    b.extend_from_slice(&0u32.to_be_bytes()); // reserved
                    b.extend_from_slice(&0u32.to_be_bytes()); // duration
                    b.extend_from_slice(&[0u8; 8]); // reserved
                    b.extend_from_slice(&0u16.to_be_bytes()); // layer
                    b.extend_from_slice(&0u16.to_be_bytes()); // alternate_group
                    b.extend_from_slice(&0u16.to_be_bytes()); // volume
                    b.extend_from_slice(&0u16.to_be_bytes()); // reserved
                    write_unity_matrix(b);
                    b.extend_from_slice(&(u32::from(v.width) << 16).to_be_bytes());
                    b.extend_from_slice(&(u32::from(v.height) << 16).to_be_bytes());
                });

                write_box(trak, b"mdia", |mdia| {
                    write_full_box(mdia, b"mdhd", 0, 0, |b| {
                        b.extend_from_slice(&0u32.to_be_bytes());
                        b.extend_from_slice(&0u32.to_be_bytes());
                        b.extend_from_slice(&VIDEO_TIMESCALE.to_be_bytes());
                        b.extend_from_slice(&0u32.to_be_bytes());
                        b.extend_from_slice(&0x55C4u16.to_be_bytes()); // "und"
                        b.extend_from_slice(&0u16.to_be_bytes());
                    });
                    write_full_box(mdia, b"hdlr", 0, 0, |b| {
                        b.extend_from_slice(&0u32.to_be_bytes());
                        b.extend_from_slice(b"vide");
                        b.extend_from_slice(&[0u8; 12]);
                        b.extend_from_slice(b"VideoHandler\0");
                    });
                    write_box(mdia, b"minf", |minf| {
                        write_full_box(minf, b"vmhd", 0, 1, |b| {
                            b.extend_from_slice(&[0u8; 8]);
                        });
                        write_dinf(minf);
                        write_box(minf, b"stbl", |stbl| {
                            write_full_box(stbl, b"stsd", 0, 0, |stsd| {
                                stsd.extend_from_slice(&1u32.to_be_bytes());
                                let (sample_fourcc, cfg_fourcc) = match v.codec {
                                    VideoCodec::H264 => (b"avc1", b"avcC"),
                                    VideoCodec::Hevc => (b"hvc1", b"hvcC"),
                                };
                                write_box(stsd, sample_fourcc, |entry| {
                                    entry.extend_from_slice(&[0u8; 6]);
                                    entry.extend_from_slice(&1u16.to_be_bytes()); // data_reference_index
                                    entry.extend_from_slice(&[0u8; 16]);
                                    entry.extend_from_slice(&v.width.to_be_bytes());
                                    entry.extend_from_slice(&v.height.to_be_bytes());
                                    entry.extend_from_slice(&0x0048_0000u32.to_be_bytes()); // 72 dpi
                                    entry.extend_from_slice(&0x0048_0000u32.to_be_bytes()); // 72 dpi
                                    entry.extend_from_slice(&0u32.to_be_bytes());
                                    entry.extend_from_slice(&1u16.to_be_bytes()); // frame_count
                                    entry.extend_from_slice(&[0u8; 32]); // compressorname
                                    entry.extend_from_slice(&0x0018u16.to_be_bytes()); // depth = 24
                                    entry.extend_from_slice(&0xFFFFu16.to_be_bytes()); // pre_defined = -1
                                    write_box(entry, cfg_fourcc, |cfg| {
                                        cfg.extend_from_slice(&v.decoder_config);
                                    });
                                    write_box(entry, b"pasp", |pasp| {
                                        pasp.extend_from_slice(&1u32.to_be_bytes());
                                        pasp.extend_from_slice(&1u32.to_be_bytes());
                                    });
                                });
                            });
                            write_empty_sample_tables(stbl);
                        });
                    });
                });
            });
        }

        // Audio trak (track_ID = 2)
        if let Some(a) = audio {
            write_box(moov, b"trak", |trak| {
                write_full_box(trak, b"tkhd", 0, 0x0000_0003, |b| {
                    b.extend_from_slice(&0u32.to_be_bytes());
                    b.extend_from_slice(&0u32.to_be_bytes());
                    b.extend_from_slice(&2u32.to_be_bytes()); // track_ID = 2
                    b.extend_from_slice(&0u32.to_be_bytes());
                    b.extend_from_slice(&0u32.to_be_bytes());
                    b.extend_from_slice(&[0u8; 8]);
                    b.extend_from_slice(&0u16.to_be_bytes());
                    b.extend_from_slice(&0u16.to_be_bytes());
                    b.extend_from_slice(&0x0100u16.to_be_bytes()); // volume = 1.0
                    b.extend_from_slice(&0u16.to_be_bytes());
                    write_unity_matrix(b);
                    b.extend_from_slice(&0u32.to_be_bytes());
                    b.extend_from_slice(&0u32.to_be_bytes());
                });

                write_box(trak, b"mdia", |mdia| {
                    write_full_box(mdia, b"mdhd", 0, 0, |b| {
                        b.extend_from_slice(&0u32.to_be_bytes());
                        b.extend_from_slice(&0u32.to_be_bytes());
                        b.extend_from_slice(&a.sample_rate.to_be_bytes());
                        b.extend_from_slice(&0u32.to_be_bytes());
                        b.extend_from_slice(&0x55C4u16.to_be_bytes());
                        b.extend_from_slice(&0u16.to_be_bytes());
                    });
                    write_full_box(mdia, b"hdlr", 0, 0, |b| {
                        b.extend_from_slice(&0u32.to_be_bytes());
                        b.extend_from_slice(b"soun");
                        b.extend_from_slice(&[0u8; 12]);
                        b.extend_from_slice(b"SoundHandler\0");
                    });
                    write_box(mdia, b"minf", |minf| {
                        write_full_box(minf, b"smhd", 0, 0, |b| {
                            b.extend_from_slice(&[0u8; 4]);
                        });
                        write_dinf(minf);
                        write_box(minf, b"stbl", |stbl| {
                            write_full_box(stbl, b"stsd", 0, 0, |stsd| {
                                stsd.extend_from_slice(&1u32.to_be_bytes());
                                write_box(stsd, b"mp4a", |entry| {
                                    entry.extend_from_slice(&[0u8; 6]);
                                    entry.extend_from_slice(&1u16.to_be_bytes());
                                    entry.extend_from_slice(&[0u8; 8]);
                                    entry.extend_from_slice(&a.channels.to_be_bytes());
                                    entry.extend_from_slice(&16u16.to_be_bytes()); // sampleSize
                                    entry.extend_from_slice(&0u16.to_be_bytes());
                                    entry.extend_from_slice(&0u16.to_be_bytes());
                                    let sr_fixed = a.sample_rate.min(65_535) << 16;
                                    entry.extend_from_slice(&sr_fixed.to_be_bytes());
                                    write_esds_box(entry, &a.audio_specific_config);
                                });
                            });
                            write_empty_sample_tables(stbl);
                        });
                    });
                });
            });
        }

        // mvex
        write_box(moov, b"mvex", |mvex| {
            if video.is_some() {
                write_full_box(mvex, b"trex", 0, 0, |b| {
                    b.extend_from_slice(&1u32.to_be_bytes()); // track_ID = 1
                    b.extend_from_slice(&1u32.to_be_bytes()); // default_sample_description_index
                    b.extend_from_slice(&0u32.to_be_bytes()); // default_sample_duration
                    b.extend_from_slice(&0u32.to_be_bytes()); // default_sample_size
                    b.extend_from_slice(&0u32.to_be_bytes()); // default_sample_flags
                });
            }
            if audio.is_some() {
                write_full_box(mvex, b"trex", 0, 0, |b| {
                    b.extend_from_slice(&2u32.to_be_bytes()); // track_ID = 2
                    b.extend_from_slice(&1u32.to_be_bytes()); // default_sample_description_index
                    b.extend_from_slice(&1024u32.to_be_bytes()); // default_sample_duration
                    b.extend_from_slice(&0u32.to_be_bytes()); // default_sample_size
                    b.extend_from_slice(&0x0200_0000u32.to_be_bytes()); // sync sample
                });
            }
        });
    });

    out
}

/// Build one independent CMAF media fragment (`styp` + `moof` + `mdat`).
#[must_use]
#[allow(clippy::too_many_arguments)]
pub fn build_media_fragment(
    sequence_number: u32,
    video_base_dts_90k: u64,
    video_samples: &[VideoSampleEntry],
    video_default_dur_90k: u32,
    video_data: &[u8],
    audio_base_dts_ticks: u64,
    audio_samples: &[AudioSampleEntry],
    audio_data: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(
        256 + video_samples.len() * 16 + audio_samples.len() * 8 + video_data.len() + audio_data.len(),
    );

    // styp
    write_box(&mut out, b"styp", |b| {
        b.extend_from_slice(b"msdh");
        b.extend_from_slice(&0u32.to_be_bytes());
        b.extend_from_slice(b"msdh");
        b.extend_from_slice(b"msix");
        b.extend_from_slice(b"cmfc");
    });

    let moof_start = out.len();
    let mut video_offset_pos: Option<usize> = None;
    let mut audio_offset_pos: Option<usize> = None;

    // moof
    write_box(&mut out, b"moof", |moof| {
        write_full_box(moof, b"mfhd", 0, 0, |b| {
            b.extend_from_slice(&sequence_number.to_be_bytes());
        });

        // Video traf (track_ID = 1)
        if !video_samples.is_empty() {
            write_box(moof, b"traf", |traf| {
                // tfhd: flags = 0x020000 (default-base-is-moof)
                write_full_box(traf, b"tfhd", 0, 0x0002_0000, |b| {
                    b.extend_from_slice(&1u32.to_be_bytes());
                });
                // tfdt v1 (64-bit baseMediaDecodeTime)
                write_full_box(traf, b"tfdt", 1, 0, |b| {
                    b.extend_from_slice(&video_base_dts_90k.to_be_bytes());
                });
                // trun v1: data-offset(0x01) + duration(0x100) + size(0x200) + flags(0x400) + cts(0x800)
                write_full_box(traf, b"trun", 1, 0x0000_0F01, |b| {
                    b.extend_from_slice(&(video_samples.len() as u32).to_be_bytes());
                    video_offset_pos = Some(b.len());
                    b.extend_from_slice(&0i32.to_be_bytes()); // patched after moof completes

                    let fallback_dur = video_default_dur_90k.max(1);
                    for idx in 0..video_samples.len() {
                        let s = video_samples[idx];
                        let dur = if idx + 1 < video_samples.len() {
                            let delta = video_samples[idx + 1].dts_90k - s.dts_90k;
                            if delta > 0 && delta <= 90_000 * 5 {
                                delta as u32
                            } else {
                                fallback_dur
                            }
                        } else {
                            fallback_dur
                        };
                        let flags: u32 = if s.is_keyframe {
                            0x0200_0000 // sample_depends_on=2 (does not depend on others)
                        } else {
                            0x0101_0000 // sample_depends_on=1 | sample_is_non_sync_sample=1
                        };
                        let cts = (s.pts_90k - s.dts_90k)
                            .clamp(i64::from(i32::MIN), i64::from(i32::MAX))
                            as i32;
                        b.extend_from_slice(&dur.to_be_bytes());
                        b.extend_from_slice(&s.size.to_be_bytes());
                        b.extend_from_slice(&flags.to_be_bytes());
                        b.extend_from_slice(&cts.to_be_bytes());
                    }
                });
            });
        }

        // Audio traf (track_ID = 2)
        if !audio_samples.is_empty() {
            write_box(moof, b"traf", |traf| {
                // tfhd: default-base-is-moof (0x020000) | default-sample-flags-present (0x000020)
                write_full_box(traf, b"tfhd", 0, 0x0002_0020, |b| {
                    b.extend_from_slice(&2u32.to_be_bytes());
                    b.extend_from_slice(&0x0200_0000u32.to_be_bytes()); // all AAC samples are sync
                });
                // tfdt v1 (64-bit baseMediaDecodeTime in audio sample_rate timescale)
                write_full_box(traf, b"tfdt", 1, 0, |b| {
                    b.extend_from_slice(&audio_base_dts_ticks.to_be_bytes());
                });
                // trun v0: data-offset(0x01) + duration(0x100) + size(0x200)
                write_full_box(traf, b"trun", 0, 0x0000_0301, |b| {
                    b.extend_from_slice(&(audio_samples.len() as u32).to_be_bytes());
                    audio_offset_pos = Some(b.len());
                    b.extend_from_slice(&0i32.to_be_bytes()); // patched after moof completes

                    for s in audio_samples {
                        b.extend_from_slice(&s.duration_ticks.to_be_bytes());
                        b.extend_from_slice(&s.size.to_be_bytes());
                    }
                });
            });
        }
    });

    let moof_size = out.len() - moof_start;
    if let Some(pos) = video_offset_pos {
        let offset = (moof_size + 8) as i32;
        out[pos..pos + 4].copy_from_slice(&offset.to_be_bytes());
    }
    if let Some(pos) = audio_offset_pos {
        let offset = (moof_size + 8 + video_data.len()) as i32;
        out[pos..pos + 4].copy_from_slice(&offset.to_be_bytes());
    }

    // mdat
    let mdat_size = (8 + video_data.len() + audio_data.len()) as u32;
    out.extend_from_slice(&mdat_size.to_be_bytes());
    out.extend_from_slice(b"mdat");
    out.extend_from_slice(video_data);
    out.extend_from_slice(audio_data);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_valid_init_and_fragment_boxes_with_exact_trun_offsets() {
        let sps: Vec<u8> = vec![
            0x67, 0x64, 0x00, 0x28, 0xAC, 0xD9, 0x40, 0x78, 0x02, 0x27, 0xE5, 0xC0, 0x44, 0x00,
            0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xF0, 0x3C, 0x60, 0xC6, 0x58,
        ];
        let pps: Vec<u8> = vec![0x68, 0xEE, 0x3C, 0x80];
        let avcc = build_avcc_from_sps_pps(&[sps], &[pps]).expect("avcc");
        let vcfg = VideoTrackConfig {
            codec: VideoCodec::H264,
            width: 1920,
            height: 1080,
            decoder_config: avcc,
        };
        let acfg = parse_audio_specific_config(&[0x12, 0x10]).expect("aac 44.1k stereo");
        assert_eq!(acfg.sample_rate, 44_100);
        assert_eq!(acfg.channels, 2);

        let init = build_init_segment(Some(&vcfg), Some(&acfg));
        assert_eq!(&init[4..8], b"ftyp");
        let ftyp_size = u32::from_be_bytes([init[0], init[1], init[2], init[3]]) as usize;
        assert_eq!(&init[ftyp_size + 4..ftyp_size + 8], b"moov");
        let moov_size = u32::from_be_bytes([
            init[ftyp_size],
            init[ftyp_size + 1],
            init[ftyp_size + 2],
            init[ftyp_size + 3],
        ]) as usize;
        assert_eq!(ftyp_size + moov_size, init.len());

        let vdata = vec![0x00, 0x00, 0x00, 0x04, 0x65, 0x88, 0x84, 0x21];
        let adata = vec![0xDE, 0xAD, 0xBE, 0xEF];
        let frag = build_media_fragment(
            1,
            0,
            &[VideoSampleEntry {
                dts_90k: 0,
                pts_90k: 3000,
                size: vdata.len() as u32,
                is_keyframe: true,
            }],
            3000,
            &vdata,
            0,
            &[AudioSampleEntry {
                duration_ticks: 1024,
                size: adata.len() as u32,
            }],
            &adata,
        );
        assert_eq!(&frag[4..8], b"styp");
        let styp_size = u32::from_be_bytes([frag[0], frag[1], frag[2], frag[3]]) as usize;
        assert_eq!(&frag[styp_size + 4..styp_size + 8], b"moof");
        let moof_size = u32::from_be_bytes([
            frag[styp_size],
            frag[styp_size + 1],
            frag[styp_size + 2],
            frag[styp_size + 3],
        ]) as usize;
        let mdat_pos = styp_size + moof_size;
        assert_eq!(&frag[mdat_pos + 4..mdat_pos + 8], b"mdat");
        assert_eq!(&frag[mdat_pos + 8..mdat_pos + 8 + vdata.len()], vdata.as_slice());
        assert_eq!(
            &frag[mdat_pos + 8 + vdata.len()..],
            adata.as_slice()
        );
    }

    #[test]
    fn splits_concatenated_adts_frames_cleanly() {
        // Two 11-byte ADTS frames (7B header + 4B payload each)
        let f1: [u8; 11] = [0xFF, 0xF1, 0x50, 0x80, 0x01, 0x7F, 0xFC, 0xAA, 0xBB, 0xCC, 0xDD];
        let f2: [u8; 11] = [0xFF, 0xF1, 0x50, 0x80, 0x01, 0x7F, 0xFC, 0x11, 0x22, 0x33, 0x44];
        let mut combined = Vec::new();
        combined.extend_from_slice(&f1);
        combined.extend_from_slice(&f2);
        let frames = split_adts_frames(&combined);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].0.sample_rate, 44_100);
        assert_eq!(frames[0].1, &[0xAA, 0xBB, 0xCC, 0xDD]);
        assert_eq!(frames[1].1, &[0x11, 0x22, 0x33, 0x44]);
    }
}
