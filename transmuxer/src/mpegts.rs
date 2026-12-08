//! Spec-compliant ISO/IEC 13818-1 188-byte MPEG-TS muxer.
//!
//! Zero heap allocation in the per-packet hot path: packets are assembled in a
//! fixed `[u8; 188]` stack buffer and flushed directly into the segment writer.

use std::io::Write;

use crate::error::Result;

pub const TS_PACKET_SIZE: usize = 188;
pub const TS_SYNC_BYTE: u8 = 0x47;

pub const PID_PAT: u16 = 0x0000;
pub const PID_PMT: u16 = 0x1000;
pub const PID_VIDEO: u16 = 0x0100;
pub const PID_AUDIO: u16 = 0x0101;

pub const STREAM_TYPE_H264: u8 = 0x1B;
pub const STREAM_TYPE_HEVC: u8 = 0x24;
pub const STREAM_TYPE_AAC_ADTS: u8 = 0x0F;

/// 33-bit 90 kHz timestamp mask (`2^33 - 1`).
pub const PTS_MASK: u64 = 0x1_FFFF_FFFF;

/// Initial mux delay offset in 90 kHz ticks (1.4s, matching FFmpeg's mpegts muxer)
/// so negative composition-time offsets on B-frames never underflow below 0.
pub const INITIAL_PTS_OFFSET_90K: i64 = 126_000;

/// Supported video elementary stream codecs in MPEG-TS.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoCodec {
    H264,
    Hevc,
}

impl VideoCodec {
    #[must_use]
    pub const fn stream_type(self) -> u8 {
        match self {
            Self::H264 => STREAM_TYPE_H264,
            Self::Hevc => STREAM_TYPE_HEVC,
        }
    }

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::Hevc => "hevc",
        }
    }
}

/// Compile-time 256-entry lookup table for ISO/IEC 13818-1 CRC-32/MPEG-2
/// (poly `0x04C11DB7`, init `0xFFFFFFFF`, no reflection, no final XOR).
const CRC32_MPEG2_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut crc = (i as u32) << 24;
        let mut bit = 0;
        while bit < 8 {
            if (crc & 0x8000_0000) != 0 {
                crc = (crc << 1) ^ 0x04C1_1DB7;
            } else {
                crc <<= 1;
            }
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};

/// ISO/IEC 13818-1 CRC-32/MPEG-2 (poly `0x04C11DB7`, init `0xFFFFFFFF`, no reflection, no final XOR).
#[must_use]
pub fn crc32_mpeg2(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        let idx = (((crc >> 24) as u8) ^ byte) as usize;
        crc = (crc << 8) ^ CRC32_MPEG2_TABLE[idx];
    }
    crc
}

/// Encode a 33-bit 90 kHz PES timestamp into 5 bytes with the given 4-bit prefix
/// (`0x20` = PTS only, `0x30` = PTS before DTS, `0x10` = DTS).
#[inline]
fn encode_pes_ts(buf: &mut [u8], prefix: u8, ts_90k: u64) {
    let ts = ts_90k & PTS_MASK;
    buf[0] = prefix | (((ts >> 30) & 0x07) as u8) << 1 | 0x01;
    buf[1] = ((ts >> 22) & 0xFF) as u8;
    buf[2] = (((ts >> 15) & 0x7F) as u8) << 1 | 0x01;
    buf[3] = ((ts >> 7) & 0xFF) as u8;
    buf[4] = ((ts & 0x7F) as u8) << 1 | 0x01;
}

/// Encode a 33-bit PCR base (90 kHz) + 9-bit extension (0) into 6 bytes.
#[inline]
fn encode_pcr(buf: &mut [u8], pcr_base_90k: u64) {
    let base = pcr_base_90k & PTS_MASK;
    buf[0] = ((base >> 25) & 0xFF) as u8;
    buf[1] = ((base >> 17) & 0xFF) as u8;
    buf[2] = ((base >> 9) & 0xFF) as u8;
    buf[3] = ((base >> 1) & 0xFF) as u8;
    buf[4] = (((base & 1) as u8) << 7) | 0x7E;
    buf[5] = 0x00;
}

/// Stateful MPEG-TS packetizer tracking continuity counters, track declarations,
/// and PCR cadence across packets and segments.
#[derive(Debug)]
pub struct MpegTsMuxer {
    video_codec: Option<VideoCodec>,
    has_audio: bool,
    pmt_version: u8,
    cc_pat: u8,
    cc_pmt: u8,
    cc_video: u8,
    cc_audio: u8,
    last_pcr_90k: Option<i64>,
}

impl Default for MpegTsMuxer {
    fn default() -> Self {
        Self::new()
    }
}

impl MpegTsMuxer {
    #[must_use]
    pub const fn new() -> Self {
        Self {
            video_codec: None,
            has_audio: false,
            pmt_version: 0,
            cc_pat: 0,
            cc_pmt: 0,
            cc_video: 0,
            cc_audio: 0,
            last_pcr_90k: None,
        }
    }

    pub fn set_video_codec(&mut self, codec: VideoCodec) -> bool {
        if self.video_codec != Some(codec) {
            self.video_codec = Some(codec);
            self.pmt_version = (self.pmt_version + 1) & 0x1F;
            true
        } else {
            false
        }
    }

    pub fn set_has_audio(&mut self, has_audio: bool) -> bool {
        if self.has_audio != has_audio {
            self.has_audio = has_audio;
            self.pmt_version = (self.pmt_version + 1) & 0x1F;
            true
        } else {
            false
        }
    }

    #[must_use]
    pub const fn video_codec(&self) -> Option<VideoCodec> {
        self.video_codec
    }

    #[must_use]
    pub const fn has_audio(&self) -> bool {
        self.has_audio
    }

    /// Reset PCR cadence marker at the start of a new segment so the first packet
    /// always carries a fresh PCR. Continuity counters intentionally stay continuous
    /// across segments for smooth HLS playback.
    pub fn on_new_segment(&mut self) {
        self.last_pcr_90k = None;
    }

    /// Emit a PAT + PMT pair (2 × 188 = 376 bytes).
    pub fn write_pat_pmt<W: Write>(&mut self, out: &mut W) -> Result<usize> {
        self.write_pat(out)?;
        self.write_pmt(out)?;
        Ok(TS_PACKET_SIZE * 2)
    }

    fn write_pat<W: Write>(&mut self, out: &mut W) -> Result<()> {
        let mut pkt = [0xFFu8; TS_PACKET_SIZE];
        pkt[0] = TS_SYNC_BYTE;
        pkt[1] = 0x40 | ((PID_PAT >> 8) as u8 & 0x1F);
        pkt[2] = (PID_PAT & 0xFF) as u8;
        pkt[3] = 0x10 | (self.cc_pat & 0x0F);
        self.cc_pat = (self.cc_pat + 1) & 0x0F;

        // Pointer field
        pkt[4] = 0x00;

        // PAT section starts at offset 5 (12 bytes + 4-byte CRC = 16 bytes)
        let sec = &mut pkt[5..21];
        sec[0] = 0x00; // table_id = PAT
        sec[1] = 0xB0; // section_syntax_indicator=1, '0', reserved='11', section_len hi=0
        sec[2] = 0x0D; // section_length = 13 (5 header + 4 program + 4 CRC)
        sec[3] = 0x00; // transport_stream_id hi
        sec[4] = 0x01; // transport_stream_id lo
        sec[5] = 0xC1; // reserved='11', version=0, current_next=1
        sec[6] = 0x00; // section_number
        sec[7] = 0x00; // last_section_number
        sec[8] = 0x00; // program_number hi
        sec[9] = 0x01; // program_number lo = 1
        sec[10] = 0xE0 | ((PID_PMT >> 8) as u8 & 0x1F);
        sec[11] = (PID_PMT & 0xFF) as u8;
        let crc = crc32_mpeg2(&sec[0..12]);
        sec[12..16].copy_from_slice(&crc.to_be_bytes());

        out.write_all(&pkt)?;
        Ok(())
    }

    fn write_pmt<W: Write>(&mut self, out: &mut W) -> Result<()> {
        let mut pkt = [0xFFu8; TS_PACKET_SIZE];
        pkt[0] = TS_SYNC_BYTE;
        pkt[1] = 0x40 | ((PID_PMT >> 8) as u8 & 0x1F);
        pkt[2] = (PID_PMT & 0xFF) as u8;
        pkt[3] = 0x10 | (self.cc_pmt & 0x0F);
        self.cc_pmt = (self.cc_pmt + 1) & 0x0F;

        // Pointer field
        pkt[4] = 0x00;

        let mut stream_entries: [(u8, u16); 2] = [(0, 0); 2];
        let mut stream_count = 0usize;
        if let Some(vcodec) = self.video_codec {
            stream_entries[stream_count] = (vcodec.stream_type(), PID_VIDEO);
            stream_count += 1;
        }
        if self.has_audio {
            stream_entries[stream_count] = (STREAM_TYPE_AAC_ADTS, PID_AUDIO);
            stream_count += 1;
        }

        let pcr_pid = if self.video_codec.is_some() {
            PID_VIDEO
        } else if self.has_audio {
            PID_AUDIO
        } else {
            0x1FFF
        };

        // section_length = 9 (fixed header after length) + 5 * stream_count + 4 (CRC)
        let section_length: usize = 9 + 5 * stream_count + 4;
        let sec = &mut pkt[5..5 + 3 + section_length];
        sec[0] = 0x02; // table_id = PMT
        sec[1] = 0xB0 | ((section_length >> 8) as u8 & 0x0F);
        sec[2] = (section_length & 0xFF) as u8;
        sec[3] = 0x00; // program_number hi
        sec[4] = 0x01; // program_number lo
        sec[5] = 0xC1 | ((self.pmt_version & 0x1F) << 1);
        sec[6] = 0x00; // section_number
        sec[7] = 0x00; // last_section_number
        sec[8] = 0xE0 | ((pcr_pid >> 8) as u8 & 0x1F);
        sec[9] = (pcr_pid & 0xFF) as u8;
        sec[10] = 0xF0; // reserved='1111', program_info_length hi=0
        sec[11] = 0x00; // program_info_length lo=0

        let mut pos = 12;
        for &(stream_type, elem_pid) in &stream_entries[..stream_count] {
            sec[pos] = stream_type;
            sec[pos + 1] = 0xE0 | ((elem_pid >> 8) as u8 & 0x1F);
            sec[pos + 2] = (elem_pid & 0xFF) as u8;
            sec[pos + 3] = 0xF0;
            sec[pos + 4] = 0x00;
            pos += 5;
        }

        let crc = crc32_mpeg2(&sec[0..pos]);
        sec[pos..pos + 4].copy_from_slice(&crc.to_be_bytes());

        out.write_all(&pkt)?;
        Ok(())
    }

    /// Write a complete video access unit (Annex-B bytes) as a PES packet on `PID_VIDEO`.
    pub fn write_video_pes<W: Write>(
        &mut self,
        out: &mut W,
        annex_b: &[u8],
        pts_90k: i64,
        dts_90k: i64,
        is_keyframe: bool,
    ) -> Result<usize> {
        if annex_b.is_empty() {
            return Ok(0);
        }
        let pts_u = to_ts33(pts_90k);
        let dts_u = to_ts33(dts_90k);
        let has_dts = pts_u != dts_u;

        // Emit PCR on keyframes or at least every ~35ms (3150 ticks at 90 kHz).
        let emit_pcr = is_keyframe
            || self
                .last_pcr_90k
                .is_none_or(|prev| (dts_90k - prev).abs() >= 3150);
        if emit_pcr {
            self.last_pcr_90k = Some(dts_90k);
        }

        let mut pes_hdr = [0u8; 19];
        let hdr_len = build_pes_header(&mut pes_hdr, 0xE0, 0, pts_u, has_dts.then_some(dts_u));

        self.write_pes_packets(
            out,
            PID_VIDEO,
            true,
            &pes_hdr[..hdr_len],
            annex_b,
            is_keyframe,
            emit_pcr.then_some(dts_u),
        )
    }

    /// Write an AAC ADTS audio frame (or frames) as a PES packet on `PID_AUDIO`.
    pub fn write_audio_pes<W: Write>(
        &mut self,
        out: &mut W,
        adts_payload: &[u8],
        pts_90k: i64,
    ) -> Result<usize> {
        if adts_payload.is_empty() {
            return Ok(0);
        }
        let pts_u = to_ts33(pts_90k);
        let pes_body_len = 3 + 5 + adts_payload.len();
        let pes_packet_len = u16::try_from(pes_body_len).unwrap_or(0);

        let emit_pcr = self.video_codec.is_none()
            && self
                .last_pcr_90k
                .is_none_or(|prev| (pts_90k - prev).abs() >= 3150);
        if emit_pcr {
            self.last_pcr_90k = Some(pts_90k);
        }

        let mut pes_hdr = [0u8; 19];
        let hdr_len = build_pes_header(&mut pes_hdr, 0xC0, pes_packet_len, pts_u, None);

        self.write_pes_packets(
            out,
            PID_AUDIO,
            false,
            &pes_hdr[..hdr_len],
            adts_payload,
            false,
            emit_pcr.then_some(pts_u),
        )
    }

    #[expect(clippy::too_many_arguments)]
    fn write_pes_packets<W: Write>(
        &mut self,
        out: &mut W,
        pid: u16,
        is_video: bool,
        pes_hdr: &[u8],
        payload: &[u8],
        random_access: bool,
        pcr_90k: Option<u64>,
    ) -> Result<usize> {
        let total_len = pes_hdr.len() + payload.len();
        let mut cursor = 0usize;
        let mut first = true;
        let mut bytes_written = 0usize;

        while cursor < total_len {
            let mut pkt = [0xFFu8; TS_PACKET_SIZE];
            pkt[0] = TS_SYNC_BYTE;
            pkt[1] = (if first { 0x40 } else { 0x00 }) | ((pid >> 8) as u8 & 0x1F);
            pkt[2] = (pid & 0xFF) as u8;

            let cc = if is_video {
                let c = self.cc_video;
                self.cc_video = (self.cc_video + 1) & 0x0F;
                c
            } else {
                let c = self.cc_audio;
                self.cc_audio = (self.cc_audio + 1) & 0x0F;
                c
            };

            let remaining = total_len - cursor;
            let need_first_af = first && (random_access || pcr_90k.is_some());

            let payload_offset: usize = if need_first_af {
                let has_pcr = pcr_90k.is_some();
                // Minimum adaptation field payload: 1 flags byte + (6 bytes if PCR).
                let min_af_body = 1 + if has_pcr { 6 } else { 0 };
                // Header (4) + af_len (1) + min_af_body
                let min_overhead = 5 + min_af_body;
                let max_payload_space = TS_PACKET_SIZE - min_overhead;
                let stuffing = max_payload_space.saturating_sub(remaining);
                let af_len = min_af_body + stuffing;

                pkt[3] = 0x30 | (cc & 0x0F); // adaptation + payload
                pkt[4] = af_len as u8;
                let mut af_flags = 0u8;
                if random_access {
                    af_flags |= 0x40; // random_access_indicator
                }
                if has_pcr {
                    af_flags |= 0x10; // PCR_flag
                }
                pkt[5] = af_flags;
                if let Some(pcr) = pcr_90k {
                    encode_pcr(&mut pkt[6..12], pcr);
                }
                // Stuffing bytes are already 0xFF from array init.
                5 + af_len
            } else if remaining < TS_PACKET_SIZE - 4 {
                let stuffing = (TS_PACKET_SIZE - 4) - remaining;
                pkt[3] = 0x30 | (cc & 0x0F);
                if stuffing == 1 {
                    pkt[4] = 0x00;
                } else {
                    pkt[4] = (stuffing - 1) as u8;
                    pkt[5] = 0x00; // adaptation flags = 0
                }
                4 + stuffing
            } else {
                pkt[3] = 0x10 | (cc & 0x0F); // payload only
                4
            };

            let copy_len = TS_PACKET_SIZE - payload_offset;
            copy_from_two_slices(&mut pkt[payload_offset..TS_PACKET_SIZE], pes_hdr, payload, cursor);
            cursor += copy_len;
            first = false;

            out.write_all(&pkt)?;
            bytes_written += TS_PACKET_SIZE;
        }

        Ok(bytes_written)
    }
}

#[inline]
fn to_ts33(ts_90k: i64) -> u64 {
    (ts_90k.rem_euclid(1i64 << 33)) as u64
}

fn build_pes_header(
    out: &mut [u8; 19],
    stream_id: u8,
    pes_packet_len: u16,
    pts_u: u64,
    dts_u: Option<u64>,
) -> usize {
    out[0] = 0x00;
    out[1] = 0x00;
    out[2] = 0x01;
    out[3] = stream_id;
    out[4] = (pes_packet_len >> 8) as u8;
    out[5] = (pes_packet_len & 0xFF) as u8;
    // '10' marker + data_alignment_indicator (0x04)
    out[6] = 0x84;
    if let Some(dts) = dts_u {
        out[7] = 0xC0; // PTS + DTS
        out[8] = 10;
        encode_pes_ts(&mut out[9..14], 0x30, pts_u);
        encode_pes_ts(&mut out[14..19], 0x10, dts);
        19
    } else {
        out[7] = 0x80; // PTS only
        out[8] = 5;
        encode_pes_ts(&mut out[9..14], 0x20, pts_u);
        14
    }
}

#[inline]
fn copy_from_two_slices(dst: &mut [u8], first: &[u8], second: &[u8], offset: usize) {
    let mut dst_pos = 0usize;
    let mut src_pos = offset;
    if src_pos < first.len() {
        let take = (first.len() - src_pos).min(dst.len());
        dst[..take].copy_from_slice(&first[src_pos..src_pos + take]);
        dst_pos += take;
        src_pos += take;
    }
    if dst_pos < dst.len() {
        let sec_offset = src_pos - first.len();
        let take = dst.len() - dst_pos;
        dst[dst_pos..].copy_from_slice(&second[sec_offset..sec_offset + take]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc32_mpeg2_matches_known_pat_vector() {
        // Standard PAT for TSID=1, program 1 -> PMT PID 0x1000
        let pat_body = [
            0x00, 0xB0, 0x0D, 0x00, 0x01, 0xC1, 0x00, 0x00, 0x00, 0x01, 0xF0, 0x00,
        ];
        // Self-check: CRC over (section + CRC) in MPEG-2 CRC-32 is always 0.
        let crc = crc32_mpeg2(&pat_body);
        let mut with_crc = Vec::from(pat_body);
        with_crc.extend_from_slice(&crc.to_be_bytes());
        assert_eq!(crc32_mpeg2(&with_crc), 0);
    }

    #[test]
    fn muxer_writes_aligned_188_byte_packets_with_pat_pmt_and_pes() {
        let mut muxer = MpegTsMuxer::new();
        muxer.set_video_codec(VideoCodec::H264);
        muxer.set_has_audio(true);

        let mut buf = Vec::new();
        muxer.write_pat_pmt(&mut buf).expect("pat/pmt write");
        assert_eq!(buf.len(), TS_PACKET_SIZE * 2);
        assert_eq!(buf[0], TS_SYNC_BYTE);
        assert_eq!(buf[TS_PACKET_SIZE], TS_SYNC_BYTE);

        let fake_nal = vec![0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x00, 0x10];
        muxer
            .write_video_pes(&mut buf, &fake_nal, 129_000, 126_000, true)
            .expect("video pes");
        assert_eq!(buf.len() % TS_PACKET_SIZE, 0);

        let fake_adts = vec![0xFF, 0xF1, 0x50, 0x80, 0x01, 0x3F, 0xFC, 0xDE, 0xAD];
        muxer
            .write_audio_pes(&mut buf, &fake_adts, 126_000)
            .expect("audio pes");
        assert_eq!(buf.len() % TS_PACKET_SIZE, 0);
        for chunk in buf.as_chunks::<TS_PACKET_SIZE>().0 {
            assert_eq!(chunk[0], TS_SYNC_BYTE);
        }
    }
}
