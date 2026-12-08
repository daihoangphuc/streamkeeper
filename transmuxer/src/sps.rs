//! Pure safe-Rust H.264 / HEVC SPS dimension parser and MPEG-TS stream metadata prober.
//!
//! Extracts `resolution` (`{w}x{h}`), `video_codec` (`h264`/`hevc`), and `audio_codec`
//! (`aac`) directly from in-memory bitstream headers with zero `ffprobe` overhead.

use serde::{Deserialize, Serialize};

use crate::mpegts::VideoCodec;
use crate::ts_demux::{TsDemuxer, TsEvent};

const MAX_SPS_RBSP_BYTES: usize = 256;
const MIN_DIM: u32 = 16;
const MAX_DIM: u32 = 16_384;

/// Detected elementary-stream metadata ready for persistence & API reporting.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_codec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_codec: Option<String>,
}

impl StreamMetadata {
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.resolution.is_none() && self.video_codec.is_none() && self.audio_codec.is_none()
    }

    /// Fill any missing fields from `other` without overwriting already-known values.
    pub fn merge_from(&mut self, other: &Self) {
        if self.resolution.is_none() {
            if let Some(res) = &other.resolution {
                self.resolution = Some(res.clone());
            }
        }
        if self.video_codec.is_none() {
            if let Some(vc) = &other.video_codec {
                self.video_codec = Some(vc.clone());
            }
        }
        if self.audio_codec.is_none() {
            if let Some(ac) = &other.audio_codec {
                self.audio_codec = Some(ac.clone());
            }
        }
    }
}

/// Remove ISO/IEC 14496-10 / 23008-2 emulation prevention `0x03` bytes following `0x00 0x00`.
fn unescape_rbsp(src: &[u8], max_out: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len().min(max_out));
    let mut zero_count: usize = 0;
    for &b in src {
        if zero_count >= 2 && b == 0x03 {
            zero_count = 0;
            continue;
        }
        out.push(b);
        if out.len() >= max_out {
            break;
        }
        if b == 0x00 {
            zero_count += 1;
        } else {
            zero_count = 0;
        }
    }
    out
}

struct BitReader<'a> {
    data: &'a [u8],
    bit_pos: usize,
}

impl<'a> BitReader<'a> {
    const fn new(data: &'a [u8]) -> Self {
        Self { data, bit_pos: 0 }
    }

    fn read_bit(&mut self) -> Option<u8> {
        let byte_idx = self.bit_pos / 8;
        let bit_offset = 7 - (self.bit_pos % 8);
        let byte = *self.data.get(byte_idx)?;
        self.bit_pos += 1;
        Some((byte >> bit_offset) & 1)
    }

    fn read_bits(&mut self, n: usize) -> Option<u32> {
        if n == 0 {
            return Some(0);
        }
        if n > 32 {
            return None;
        }
        let mut val = 0u32;
        for _ in 0..n {
            val = (val << 1) | u32::from(self.read_bit()?);
        }
        Some(val)
    }

    fn skip_bits(&mut self, n: usize) -> Option<()> {
        let next = self.bit_pos.checked_add(n)?;
        let total = self.data.len().checked_mul(8)?;
        if next > total {
            return None;
        }
        self.bit_pos = next;
        Some(())
    }

    fn read_ue(&mut self) -> Option<u32> {
        let mut zeros = 0usize;
        while self.read_bit()? == 0 {
            zeros += 1;
            if zeros > 31 {
                return None;
            }
        }
        if zeros == 0 {
            return Some(0);
        }
        let suffix = self.read_bits(zeros)?;
        let base = (1u64 << zeros) - 1;
        let value = base.checked_add(u64::from(suffix))?;
        u32::try_from(value).ok()
    }

    fn read_se(&mut self) -> Option<i32> {
        let code = self.read_ue()?;
        let mag = (u64::from(code) + 1) >> 1;
        if (code & 1) != 0 {
            i32::try_from(mag).ok()
        } else {
            let signed = -(mag as i64);
            i32::try_from(signed).ok()
        }
    }
}

/// Parse display `(width, height)` from a raw H.264/AVC SPS NAL unit (without start code).
#[must_use]
pub fn parse_h264_sps_dimensions(nal: &[u8]) -> Option<(u32, u32)> {
    if nal.len() < 4 || (nal[0] & 0x1F) != 7 {
        return None;
    }
    let rbsp = unescape_rbsp(&nal[1..], MAX_SPS_RBSP_BYTES);
    let mut br = BitReader::new(&rbsp);

    let profile_idc = br.read_bits(8)?;
    let _constraint_flags = br.read_bits(8)?;
    let _level_idc = br.read_bits(8)?;
    let _sps_id = br.read_ue()?;

    let mut chroma_format_idc = 1u32;
    let mut separate_color_plane = false;

    if matches!(
        profile_idc,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    ) {
        chroma_format_idc = br.read_ue()?;
        if chroma_format_idc > 3 {
            return None;
        }
        if chroma_format_idc == 3 {
            separate_color_plane = br.read_bit()? == 1;
        }
        let _bit_depth_luma_minus8 = br.read_ue()?;
        let _bit_depth_chroma_minus8 = br.read_ue()?;
        let _qpprime_y_zero_transform_bypass = br.read_bit()?;
        let seq_scaling_matrix_present = br.read_bit()?;
        if seq_scaling_matrix_present == 1 {
            let list_count = if chroma_format_idc != 3 { 8 } else { 12 };
            for i in 0..list_count {
                if br.read_bit()? == 1 {
                    let size = if i < 6 { 16 } else { 64 };
                    let mut last_scale = 8i64;
                    let mut next_scale = 8i64;
                    for _ in 0..size {
                        if next_scale != 0 {
                            let delta = i64::from(br.read_se()?);
                            next_scale = (last_scale + delta + 256).rem_euclid(256);
                        }
                        if next_scale != 0 {
                            last_scale = next_scale;
                        }
                    }
                }
            }
        }
    }

    let _log2_max_frame_num_minus4 = br.read_ue()?;
    let pic_order_cnt_type = br.read_ue()?;
    match pic_order_cnt_type {
        0 => {
            let _log2_max_pic_order_cnt_lsb_minus4 = br.read_ue()?;
        }
        1 => {
            br.skip_bits(1)?; // delta_pic_order_always_zero_flag
            let _offset_for_non_ref_pic = br.read_se()?;
            let _offset_for_top_to_bottom_field = br.read_se()?;
            let num_ref_frames_in_poc = br.read_ue()?;
            if num_ref_frames_in_poc > 256 {
                return None;
            }
            for _ in 0..num_ref_frames_in_poc {
                let _ = br.read_se()?;
            }
        }
        2 => {}
        _ => return None,
    }

    let _max_num_ref_frames = br.read_ue()?;
    let _gaps_in_frame_num_allowed = br.read_bit()?;

    let pic_width_in_mbs_minus1 = br.read_ue()?;
    let pic_height_in_map_units_minus1 = br.read_ue()?;
    let frame_mbs_only_flag = br.read_bit()?;
    if frame_mbs_only_flag == 0 {
        br.skip_bits(1)?; // mb_adaptive_frame_field_flag
    }
    let _direct_8x8_inference_flag = br.read_bit()?;

    let (crop_left, crop_right, crop_top, crop_bottom) = if br.read_bit()? == 1 {
        (br.read_ue()?, br.read_ue()?, br.read_ue()?, br.read_ue()?)
    } else {
        (0, 0, 0, 0)
    };

    let frame_mbs_mult = 2u64 - u64::from(frame_mbs_only_flag);
    let raw_w = u64::from(pic_width_in_mbs_minus1)
        .checked_add(1)?
        .checked_mul(16)?;
    let raw_h = u64::from(pic_height_in_map_units_minus1)
        .checked_add(1)?
        .checked_mul(16)?
        .checked_mul(frame_mbs_mult)?;

    let chroma_array_type = if separate_color_plane {
        0
    } else {
        chroma_format_idc
    };
    let (crop_unit_x, crop_unit_y) = match chroma_array_type {
        0 => (1u64, frame_mbs_mult),
        1 => (2u64, 2u64 * frame_mbs_mult),
        2 => (2u64, frame_mbs_mult),
        3 => (1u64, frame_mbs_mult),
        _ => return None,
    };

    let sub_w = u64::from(crop_left)
        .checked_add(u64::from(crop_right))?
        .checked_mul(crop_unit_x)?;
    let sub_h = u64::from(crop_top)
        .checked_add(u64::from(crop_bottom))?
        .checked_mul(crop_unit_y)?;

    let w = u32::try_from(raw_w.checked_sub(sub_w)?).ok()?;
    let h = u32::try_from(raw_h.checked_sub(sub_h)?).ok()?;

    if (MIN_DIM..=MAX_DIM).contains(&w) && (MIN_DIM..=MAX_DIM).contains(&h) {
        Some((w, h))
    } else {
        None
    }
}

/// Parse display `(width, height)` from a raw HEVC/H.265 SPS NAL unit (without start code).
#[must_use]
pub fn parse_hevc_sps_dimensions(nal: &[u8]) -> Option<(u32, u32)> {
    if nal.len() < 3 || ((nal[0] >> 1) & 0x3F) != 33 {
        return None;
    }
    let rbsp = unescape_rbsp(&nal[2..], MAX_SPS_RBSP_BYTES);
    let mut br = BitReader::new(&rbsp);

    let _sps_video_parameter_set_id = br.read_bits(4)?;
    let sps_max_sub_layers_minus1 = br.read_bits(3)? as usize;
    if sps_max_sub_layers_minus1 > 6 {
        return None;
    }
    let _sps_temporal_id_nesting_flag = br.read_bit()?;

    // profile_tier_level(1, sps_max_sub_layers_minus1)
    // general_profile_space(2) + general_tier_flag(1) + general_profile_idc(5)
    // + general_profile_compatibility_flag[32](32)
    // + general_constraint_indicator_flags(48)
    // + general_level_idc(8) = 96 bits
    br.skip_bits(96)?;
    if sps_max_sub_layers_minus1 > 0 {
        let mut sub_layer_profile_present = [false; 6];
        let mut sub_layer_level_present = [false; 6];
        for i in 0..sps_max_sub_layers_minus1 {
            sub_layer_profile_present[i] = br.read_bit()? == 1;
            sub_layer_level_present[i] = br.read_bit()? == 1;
        }
        // reserved_zero_2bits for i in sps_max_sub_layers_minus1..8
        br.skip_bits(2 * (8 - sps_max_sub_layers_minus1))?;
        for i in 0..sps_max_sub_layers_minus1 {
            if sub_layer_profile_present[i] {
                br.skip_bits(88)?;
            }
            if sub_layer_level_present[i] {
                br.skip_bits(8)?;
            }
        }
    }

    let _sps_seq_parameter_set_id = br.read_ue()?;
    let chroma_format_idc = br.read_ue()?;
    if chroma_format_idc > 3 {
        return None;
    }
    if chroma_format_idc == 3 {
        br.skip_bits(1)?; // separate_color_plane_flag
    }

    let pic_width = u64::from(br.read_ue()?);
    let pic_height = u64::from(br.read_ue()?);

    let (left, right, top, bottom) = if br.read_bit()? == 1 {
        (
            u64::from(br.read_ue()?),
            u64::from(br.read_ue()?),
            u64::from(br.read_ue()?),
            u64::from(br.read_ue()?),
        )
    } else {
        (0, 0, 0, 0)
    };

    let (sub_width_c, sub_height_c) = match chroma_format_idc {
        0 | 3 => (1u64, 1u64),
        1 => (2u64, 2u64),
        2 => (2u64, 1u64),
        _ => return None,
    };

    let sub_w = left.checked_add(right)?.checked_mul(sub_width_c)?;
    let sub_h = top.checked_add(bottom)?.checked_mul(sub_height_c)?;

    let w = u32::try_from(pic_width.checked_sub(sub_w)?).ok()?;
    let h = u32::try_from(pic_height.checked_sub(sub_h)?).ok()?;

    if (MIN_DIM..=MAX_DIM).contains(&w) && (MIN_DIM..=MAX_DIM).contains(&h) {
        Some((w, h))
    } else {
        None
    }
}

/// Scan an Annex-B byte buffer for an H.264 or HEVC SPS NAL unit and return its display `(width, height)`.
#[must_use]
pub fn extract_annex_b_dimensions(codec: VideoCodec, annex_b: &[u8]) -> Option<(u32, u32)> {
    let len = annex_b.len();
    let mut i = 0usize;
    let mut nal_start: Option<usize> = None;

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
                    if let Some(dims) = parse_nal_dimensions(codec, &annex_b[start..i]) {
                        return Some(dims);
                    }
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
            return parse_nal_dimensions(codec, &annex_b[start..len]);
        }
    }
    None
}

fn parse_nal_dimensions(codec: VideoCodec, nal: &[u8]) -> Option<(u32, u32)> {
    match codec {
        VideoCodec::H264 => parse_h264_sps_dimensions(nal),
        VideoCodec::Hevc => parse_hevc_sps_dimensions(nal),
    }
}

/// Inspect a slice of MPEG-TS bytes (e.g. first <=512 KiB of a `.ts` segment) in pure safe Rust
/// to extract `resolution`, `video_codec`, and `audio_codec` without spawning `ffprobe`.
#[must_use]
pub fn probe_ts_bytes_metadata(ts_bytes: &[u8]) -> StreamMetadata {
    let mut meta = StreamMetadata::default();
    if ts_bytes.is_empty() {
        return meta;
    }

    let mut demux = TsDemuxer::new();
    let mut handle_event = |ev: TsEvent<'_>| {
        match ev {
            TsEvent::VideoFrame { codec, annex_b, .. } => {
                if meta.video_codec.is_none() {
                    meta.video_codec = Some(codec.as_str().to_owned());
                }
                if meta.resolution.is_none() {
                    if let Some((w, h)) = extract_annex_b_dimensions(codec, annex_b) {
                        meta.resolution = Some(format!("{w}x{h}"));
                    }
                }
            }
            TsEvent::AudioFrame { .. } => {
                if meta.audio_codec.is_none() {
                    meta.audio_codec = Some("aac".to_owned());
                }
            }
        }
        Ok(())
    };

    let _ = demux.push_bytes(ts_bytes, &mut handle_event);
    let _ = demux.flush_segment(&mut handle_event);

    if meta.video_codec.is_none() {
        if let Some(codec) = demux.video_codec() {
            meta.video_codec = Some(codec.as_str().to_owned());
        }
    }
    if meta.audio_codec.is_none() && demux.has_audio() {
        meta.audio_codec = Some("aac".to_owned());
    }
    meta
}

/// Inspect a CMAF / fMP4 initialization segment (`init.mp4`) in pure safe Rust to extract
/// `resolution`, `video_codec`, and `audio_codec` without spawning `ffprobe`.
#[must_use]
pub fn probe_fmp4_init_metadata(init_bytes: &[u8]) -> StreamMetadata {
    let mut meta = StreamMetadata::default();
    scan_bmff_boxes(init_bytes, &mut meta, 0);
    meta
}

fn scan_bmff_boxes(data: &[u8], meta: &mut StreamMetadata, depth: u8) {
    if depth > 12 {
        return;
    }
    let mut pos = 0usize;
    while pos + 8 <= data.len() {
        let raw_size =
            u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]) as usize;
        let fourcc = &data[pos + 4..pos + 8];
        let (hdr_len, box_size) = if raw_size == 0 {
            (8usize, data.len() - pos)
        } else if raw_size == 1 {
            if pos + 16 > data.len() {
                break;
            }
            let ext = u64::from_be_bytes([
                data[pos + 8],
                data[pos + 9],
                data[pos + 10],
                data[pos + 11],
                data[pos + 12],
                data[pos + 13],
                data[pos + 14],
                data[pos + 15],
            ]);
            let Ok(sz) = usize::try_from(ext) else {
                break;
            };
            (16usize, sz)
        } else {
            (8usize, raw_size)
        };
        if box_size < hdr_len || pos + box_size > data.len() {
            break;
        }
        let body = &data[pos + hdr_len..pos + box_size];
        match fourcc {
            b"moov" | b"trak" | b"mdia" | b"minf" | b"stbl" => {
                scan_bmff_boxes(body, meta, depth + 1);
            }
            b"stsd" if body.len() >= 8 => {
                // FullBox (4B version+flags) + entry_count (4B)
                scan_bmff_boxes(&body[8..], meta, depth + 1);
            }
            b"avc1" | b"avc3" if body.len() >= 78 => {
                if meta.video_codec.is_none() {
                    meta.video_codec = Some("h264".to_owned());
                }
                scan_bmff_boxes(&body[78..], meta, depth + 1);
                if meta.resolution.is_none() {
                    let w = u32::from(u16::from_be_bytes([body[24], body[25]]));
                    let h = u32::from(u16::from_be_bytes([body[26], body[27]]));
                    if (MIN_DIM..=MAX_DIM).contains(&w) && (MIN_DIM..=MAX_DIM).contains(&h) {
                        meta.resolution = Some(format!("{w}x{h}"));
                    }
                }
            }
            b"hvc1" | b"hev1" if body.len() >= 78 => {
                if meta.video_codec.is_none() {
                    meta.video_codec = Some("hevc".to_owned());
                }
                scan_bmff_boxes(&body[78..], meta, depth + 1);
                if meta.resolution.is_none() {
                    let w = u32::from(u16::from_be_bytes([body[24], body[25]]));
                    let h = u32::from(u16::from_be_bytes([body[26], body[27]]));
                    if (MIN_DIM..=MAX_DIM).contains(&w) && (MIN_DIM..=MAX_DIM).contains(&h) {
                        meta.resolution = Some(format!("{w}x{h}"));
                    }
                }
            }
            b"mp4a" if meta.audio_codec.is_none() => {
                meta.audio_codec = Some("aac".to_owned());
            }
            b"avcC" if body.len() >= 8 => {
                if meta.video_codec.is_none() {
                    meta.video_codec = Some("h264".to_owned());
                }
                if meta.resolution.is_none() {
                    let num_sps = usize::from(body[5] & 0x1F);
                    let mut p = 6usize;
                    for _ in 0..num_sps {
                        if p + 2 > body.len() {
                            break;
                        }
                        let slen = usize::from(u16::from_be_bytes([body[p], body[p + 1]]));
                        p += 2;
                        if p + slen > body.len() {
                            break;
                        }
                        if let Some((w, h)) = parse_h264_sps_dimensions(&body[p..p + slen]) {
                            meta.resolution = Some(format!("{w}x{h}"));
                            break;
                        }
                        p += slen;
                    }
                }
            }
            b"hvcC" if body.len() >= 23 => {
                if meta.video_codec.is_none() {
                    meta.video_codec = Some("hevc".to_owned());
                }
                if meta.resolution.is_none() {
                    let num_arrays = usize::from(body[22]);
                    let mut p = 23usize;
                    'outer: for _ in 0..num_arrays {
                        if p + 3 > body.len() {
                            break;
                        }
                        let nal_type = body[p] & 0x3F;
                        let count = usize::from(u16::from_be_bytes([body[p + 1], body[p + 2]]));
                        p += 3;
                        for _ in 0..count {
                            if p + 2 > body.len() {
                                break 'outer;
                            }
                            let nlen = usize::from(u16::from_be_bytes([body[p], body[p + 1]]));
                            p += 2;
                            if p + nlen > body.len() {
                                break 'outer;
                            }
                            if nal_type == 33 {
                                if let Some((w, h)) = parse_hevc_sps_dimensions(&body[p..p + nlen])
                                {
                                    meta.resolution = Some(format!("{w}x{h}"));
                                    break 'outer;
                                }
                            }
                            p += nlen;
                        }
                    }
                }
            }
            _ => {}
        }
        pos += box_size;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mpegts::MpegTsMuxer;

    struct BitWriter {
        bytes: Vec<u8>,
        cur: u8,
        used: u8,
    }

    impl BitWriter {
        fn new() -> Self {
            Self {
                bytes: Vec::new(),
                cur: 0,
                used: 0,
            }
        }

        fn write_bit(&mut self, bit: u8) {
            self.cur = (self.cur << 1) | (bit & 1);
            self.used += 1;
            if self.used == 8 {
                self.bytes.push(self.cur);
                self.cur = 0;
                self.used = 0;
            }
        }

        fn write_bits(&mut self, val: u32, count: usize) {
            for shift in (0..count).rev() {
                self.write_bit(((val >> shift) & 1) as u8);
            }
        }

        fn write_ue(&mut self, val: u32) {
            let code_num = u64::from(val) + 1;
            let bits = 64 - code_num.leading_zeros() as usize;
            let leading_zeros = bits - 1;
            for _ in 0..leading_zeros {
                self.write_bit(0);
            }
            self.write_bits(code_num as u32, bits);
        }

        fn finish(mut self) -> Vec<u8> {
            if self.used > 0 {
                self.cur <<= 8 - self.used;
                self.bytes.push(self.cur);
            }
            self.bytes
        }
    }

    fn escape_rbsp(rbsp: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(rbsp.len() + 4);
        let mut zeros = 0usize;
        for &b in rbsp {
            if zeros >= 2 && b <= 0x03 {
                out.push(0x03);
                zeros = 0;
            }
            out.push(b);
            if b == 0x00 {
                zeros += 1;
            } else {
                zeros = 0;
            }
        }
        out
    }

    fn synth_h264_sps(
        profile_idc: u8,
        width: u32,
        height: u32,
        with_scaling_matrix: bool,
    ) -> Vec<u8> {
        let mbs_w = width.div_ceil(16);
        let mbs_h = height.div_ceil(16);
        let crop_right = (mbs_w * 16 - width) / 2;
        let crop_bottom = (mbs_h * 16 - height) / 2;

        let mut bw = BitWriter::new();
        bw.write_bits(u32::from(profile_idc), 8);
        bw.write_bits(0, 8); // constraints
        bw.write_bits(40, 8); // level 4.0
        bw.write_ue(0); // sps_id

        if profile_idc == 100 {
            bw.write_ue(1); // chroma_format_idc = 4:2:0
            bw.write_ue(0); // bit_depth_luma_minus8
            bw.write_ue(0); // bit_depth_chroma_minus8
            bw.write_bit(0); // qpprime_y_zero_transform_bypass
            if with_scaling_matrix {
                bw.write_bit(1);
                // 1 present 4x4 scaling list (16 zero deltas) + 7 absent lists
                bw.write_bit(1);
                for _ in 0..16 {
                    bw.write_ue(0); // se(0) -> delta=0
                }
                for _ in 1..8 {
                    bw.write_bit(0);
                }
            } else {
                bw.write_bit(0);
            }
        }

        bw.write_ue(0); // log2_max_frame_num_minus4
        bw.write_ue(0); // pic_order_cnt_type
        bw.write_ue(2); // log2_max_pic_order_cnt_lsb_minus4
        bw.write_ue(2); // max_num_ref_frames
        bw.write_bit(0); // gaps_in_frame_num_value_allowed_flag
        bw.write_ue(mbs_w - 1);
        bw.write_ue(mbs_h - 1);
        bw.write_bit(1); // frame_mbs_only_flag
        bw.write_bit(1); // direct_8x8_inference_flag
        if crop_right > 0 || crop_bottom > 0 {
            bw.write_bit(1);
            bw.write_ue(0); // left
            bw.write_ue(crop_right);
            bw.write_ue(0); // top
            bw.write_ue(crop_bottom);
        } else {
            bw.write_bit(0);
        }
        bw.write_bit(0); // vui_parameters_present_flag

        let mut nal = vec![0x67];
        nal.extend_from_slice(&escape_rbsp(&bw.finish()));
        nal
    }

    fn synth_hevc_sps(width: u32, height: u32, coded_w: u32, coded_h: u32) -> Vec<u8> {
        let mut bw = BitWriter::new();
        bw.write_bits(0, 4); // sps_video_parameter_set_id
        bw.write_bits(0, 3); // sps_max_sub_layers_minus1 = 0
        bw.write_bit(1); // sps_temporal_id_nesting_flag

        // 96-bit general profile_tier_level (contains long zero runs to exercise 0x00 0x00 0x03)
        bw.write_bits(0x01, 8); // Main profile
        bw.write_bits(0x6000_0000, 32); // compatibility flags
        bw.write_bits(0x9000_0000, 32); // constraint upper 32
        bw.write_bits(0x0000, 16); // constraint lower 16
        bw.write_bits(120, 8); // level 4.0

        bw.write_ue(0); // sps_seq_parameter_set_id
        bw.write_ue(1); // chroma_format_idc = 4:2:0
        bw.write_ue(coded_w);
        bw.write_ue(coded_h);
        if coded_w > width || coded_h > height {
            bw.write_bit(1); // conformance_window_flag
            bw.write_ue(0); // left
            bw.write_ue((coded_w - width) / 2); // right
            bw.write_ue(0); // top
            bw.write_ue((coded_h - height) / 2); // bottom
        } else {
            bw.write_bit(0);
        }
        bw.write_ue(0); // bit_depth_luma_minus8

        let mut nal = vec![0x42, 0x01]; // HEVC NAL type 33 (SPS_NUT)
        nal.extend_from_slice(&escape_rbsp(&bw.finish()));
        nal
    }

    #[test]
    fn parses_real_and_synthesized_h264_sps_dimensions() {
        // Real x264 High Profile 1920x1080 SPS (includes 00 00 03 RBSP escaping & bottom crop=8)
        let real_1080p: &[u8] = &[
            0x67, 0x64, 0x00, 0x28, 0xAC, 0xD9, 0x40, 0x78, 0x02, 0x27, 0xE5, 0xC0, 0x44, 0x00,
            0x00, 0x03, 0x00, 0x04, 0x00, 0x00, 0x03, 0x00, 0xF0, 0x3C, 0x60, 0xC6, 0x58,
        ];
        assert_eq!(parse_h264_sps_dimensions(real_1080p), Some((1920, 1080)));

        // Vertical TikTok 720x1280 Baseline
        let sps_720p = synth_h264_sps(66, 720, 1280, false);
        assert_eq!(parse_h264_sps_dimensions(&sps_720p), Some((720, 1280)));

        // Vertical TikTok 1080x1920 High Profile with horizontal crop (1088 -> 1080) & scaling list
        let sps_1080v = synth_h264_sps(100, 1080, 1920, true);
        assert_eq!(parse_h264_sps_dimensions(&sps_1080v), Some((1080, 1920)));

        // Reject malformed/truncated/wrong-type inputs cleanly
        assert_eq!(parse_h264_sps_dimensions(&[]), None);
        assert_eq!(parse_h264_sps_dimensions(&[0x68, 0xEE, 0x3C, 0x80]), None);
        assert_eq!(parse_h264_sps_dimensions(&[0x67, 0x64, 0x00, 0x1F]), None);
    }

    #[test]
    fn parses_hevc_sps_dimensions_with_conformance_window_and_rbsp_escaping() {
        let hevc_1080v = synth_hevc_sps(1080, 1920, 1088, 1920);
        // Ensure our synthetic SPS actually contains RBSP emulation-prevention bytes
        assert!(hevc_1080v.windows(3).any(|w| w == [0x00, 0x00, 0x03]));
        assert_eq!(parse_hevc_sps_dimensions(&hevc_1080v), Some((1080, 1920)));

        let hevc_720v = synth_hevc_sps(720, 1280, 720, 1280);
        assert_eq!(parse_hevc_sps_dimensions(&hevc_720v), Some((720, 1280)));

        // Reject non-SPS / truncated HEVC NALs
        assert_eq!(parse_hevc_sps_dimensions(&[0x40, 0x01, 0x0C, 0x01]), None);
        assert_eq!(parse_hevc_sps_dimensions(&[0x42, 0x01, 0x01]), None);
    }

    #[test]
    fn probe_ts_bytes_extracts_h264_and_hevc_metadata_without_ffprobe() {
        // 1) H.264 1080x1920 + AAC
        let sps_h264 = synth_h264_sps(100, 1080, 1920, false);
        let mut annex_b = Vec::new();
        annex_b.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x09, 0xF0]);
        annex_b.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
        annex_b.extend_from_slice(&sps_h264);
        annex_b.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x68, 0xEE, 0x3C, 0x80]);
        annex_b.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);

        let adts_frame: [u8; 11] = [0xFF, 0xF1, 0x50, 0x80, 0x01, 0x7F, 0xFC, 0xDE, 0xAD, 0xBE, 0xEF];

        let mut ts_buf = Vec::new();
        let mut muxer = MpegTsMuxer::new();
        muxer.set_video_codec(VideoCodec::H264);
        muxer.set_has_audio(true);
        muxer.write_pat_pmt(&mut ts_buf).expect("pat/pmt");
        muxer
            .write_video_pes(&mut ts_buf, &annex_b, 126_000, 126_000, true)
            .expect("video pes");
        muxer
            .write_audio_pes(&mut ts_buf, &adts_frame, 126_000)
            .expect("audio pes");

        let meta = probe_ts_bytes_metadata(&ts_buf);
        assert_eq!(meta.resolution.as_deref(), Some("1080x1920"));
        assert_eq!(meta.video_codec.as_deref(), Some("h264"));
        assert_eq!(meta.audio_codec.as_deref(), Some("aac"));

        // 2) HEVC 720x1280 + AAC
        let sps_hevc = synth_hevc_sps(720, 1280, 720, 1280);
        let mut hevc_ab = Vec::new();
        hevc_ab.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x46, 0x01, 0x50]);
        hevc_ab.extend_from_slice(&[0x00, 0x00, 0x00, 0x01]);
        hevc_ab.extend_from_slice(&sps_hevc);
        hevc_ab.extend_from_slice(&[0x00, 0x00, 0x00, 0x01, 0x26, 0x01, 0xAF, 0x08]);

        let mut ts_hevc = Vec::new();
        let mut muxer2 = MpegTsMuxer::new();
        muxer2.set_video_codec(VideoCodec::Hevc);
        muxer2.set_has_audio(true);
        muxer2.write_pat_pmt(&mut ts_hevc).expect("pat/pmt hevc");
        muxer2
            .write_video_pes(&mut ts_hevc, &hevc_ab, 126_000, 126_000, true)
            .expect("hevc pes");
        muxer2
            .write_audio_pes(&mut ts_hevc, &adts_frame, 126_000)
            .expect("hevc audio pes");

        let meta2 = probe_ts_bytes_metadata(&ts_hevc);
        assert_eq!(meta2.resolution.as_deref(), Some("720x1280"));
        assert_eq!(meta2.video_codec.as_deref(), Some("hevc"));
        assert_eq!(meta2.audio_codec.as_deref(), Some("aac"));
    }
}
