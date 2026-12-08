//! Zero-allocation HLS playlist & MPEG-TS segment filename helpers.

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::path::Path;

/// Parse numeric segment index from a finished HLS segment filename (`.ts` or `.m4s`).
///
/// Exact parity with Python `SEGMENT_NAME_RE = ^seg_(\d{5,8})(?:_part\d+)?\.(?:ts|m4s)$` (case-insensitive).
pub fn parse_segment_number(filename: &str) -> Option<u64> {
    let bytes = filename.as_bytes();
    let ext_len = if bytes.len() >= 12 && bytes[bytes.len() - 3..].eq_ignore_ascii_case(b".ts") {
        3
    } else if bytes.len() >= 13 && bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".m4s") {
        4
    } else {
        return None;
    };
    if !bytes[..4].eq_ignore_ascii_case(b"seg_") {
        return None;
    }

    let middle = &bytes[4..bytes.len() - ext_len];
    let digit_end = middle
        .iter()
        .position(|b| !b.is_ascii_digit())
        .unwrap_or(middle.len());

    if !(5..=8).contains(&digit_end) {
        return None;
    }

    let rest = &middle[digit_end..];
    if !rest.is_empty() {
        // Must match `(?:_part\d+)` case-insensitively
        if rest.len() < 6 || !rest[..5].eq_ignore_ascii_case(b"_part") {
            return None;
        }
        if !rest[5..].iter().all(u8::is_ascii_digit) {
            return None;
        }
    }

    let digits = std::str::from_utf8(&middle[..digit_end]).ok()?;
    digits.parse::<u64>().ok()
}

/// Returns true if `filename` matches a finished HLS media segment name (`.ts` or `.m4s`).
#[inline]
pub fn is_finished_segment(filename: &str) -> bool {
    parse_segment_number(filename).is_some()
}

/// Returns true if `filename` matches a safe CMAF/fMP4 initialization segment
/// (`init.mp4` or `init_NNNNN.mp4` with 5..=8 digits).
pub fn is_init_segment(filename: &str) -> bool {
    let bytes = filename.as_bytes();
    if bytes.eq_ignore_ascii_case(b"init.mp4") {
        return true;
    }
    // "init_" (5) + 5..=8 digits + ".mp4" (4) = 14..=17 bytes
    if !(14..=17).contains(&bytes.len()) {
        return false;
    }
    if !bytes[..5].eq_ignore_ascii_case(b"init_") {
        return false;
    }
    if !bytes[bytes.len() - 4..].eq_ignore_ascii_case(b".mp4") {
        return false;
    }
    bytes[5..bytes.len() - 4].iter().all(u8::is_ascii_digit)
}

/// Parse `#EXTINF:<duration>` duration value from a trimmed playlist line.
pub fn parse_extinf_duration(trimmed_line: &str) -> Option<f64> {
    let rest = trimmed_line.strip_prefix("#EXTINF:")?;
    let end = rest
        .bytes()
        .position(|b| !(b.is_ascii_digit() || b == b'.'))
        .unwrap_or(rest.len());
    if end == 0 {
        return None;
    }
    let val = rest[..end].parse::<f64>().ok()?;
    val.is_finite().then_some(val)
}

/// Sum all `#EXTINF` segment durations in an HLS playlist body.
pub fn total_hls_duration_seconds(manifest_body: &str) -> f64 {
    let mut total = 0.0_f64;
    let mut pending_dur = 0.0_f64;
    for raw_line in manifest_body.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with("#EXTINF:") {
            pending_dur = parse_extinf_duration(line).unwrap_or(0.0);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        total += pending_dur;
        pending_dur = 0.0;
    }
    total
}

/// Measure integer HLS duration from `playlist_path`, returning `fallback_seconds` if absent or zero.
pub fn measure_hls_duration(playlist_path: &Path, fallback_seconds: u64) -> u64 {
    let Ok(bytes) = std::fs::read(playlist_path) else {
        return fallback_seconds;
    };
    let body = String::from_utf8_lossy(&bytes);
    let total = total_hls_duration_seconds(&body);
    if total >= 1.0 && total.is_finite() {
        total as u64
    } else {
        fallback_seconds
    }
}

/// Append a salvaged segment entry to `index.m3u8` if not already referenced.
pub fn append_salvaged_playlist_entry(
    playlist_path: &Path,
    final_name: &str,
    duration: f64,
) -> std::io::Result<()> {
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(playlist_path)?;
    let mut raw = Vec::new();
    file.read_to_end(&mut raw)?;
    let body = String::from_utf8_lossy(&raw);
    if body.contains(final_name) {
        return Ok(());
    }
    if !body.is_empty() && !body.ends_with('\n') {
        file.write_all(b"\n")?;
    }
    write!(file, "#EXTINF:{duration:.6},\n{final_name}\n")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segment_filename_matching() {
        assert_eq!(parse_segment_number("seg_00000.ts"), Some(0));
        assert_eq!(parse_segment_number("seg_00123.ts"), Some(123));
        assert_eq!(parse_segment_number("seg_12345678.ts"), Some(12_345_678));
        assert_eq!(parse_segment_number("SEG_00042_part2.TS"), Some(42));
        assert_eq!(parse_segment_number("seg_00000.m4s"), Some(0));
        assert_eq!(parse_segment_number("seg_00123.m4s"), Some(123));
        assert_eq!(parse_segment_number("SEG_00042_part2.M4S"), Some(42));

        assert_eq!(parse_segment_number("seg_0001.ts"), None);
        assert_eq!(parse_segment_number("seg_0001.m4s"), None);
        assert_eq!(parse_segment_number("seg_123456789.ts"), None);
        assert_eq!(parse_segment_number("seg_00001.ts.tmp"), None);
        assert_eq!(parse_segment_number("seg_00001.m4s.tmp"), None);
        assert_eq!(parse_segment_number("seg_00001_part.ts"), None);
        assert_eq!(parse_segment_number("../seg_00001.ts"), None);
        assert_eq!(parse_segment_number("thumb.jpg"), None);
        assert_eq!(parse_segment_number("init.mp4"), None);

        assert!(is_init_segment("init.mp4"));
        assert!(is_init_segment("init_00012.mp4"));
        assert!(is_init_segment("INIT_12345678.MP4"));
        assert!(!is_init_segment("init_123.mp4"));
        assert!(!is_init_segment("init.mp4.tmp"));
        assert!(!is_init_segment("../init.mp4"));
        assert!(!is_init_segment("final.mp4"));
    }

    #[test]
    fn hls_duration_sums_extinf_correctly() {
        let m3u8 = "\
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:10
#EXTINF:10.000000,
seg_00000.ts
#EXTINF:9.750000,
seg_00001.ts
#EXT-X-DISCONTINUITY
#EXTINF:5.500000,
seg_00002.ts
#EXT-X-ENDLIST
";
        let dur = total_hls_duration_seconds(m3u8);
        assert!((dur - 25.25).abs() < 1e-6);
    }

    #[test]
    fn append_salvaged_entry_is_idempotent() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("index.m3u8");
        std::fs::write(&path, "#EXTM3U\n#EXTINF:10.0,\nseg_00000.ts").expect("write");

        append_salvaged_playlist_entry(&path, "seg_00001.ts", 4.25).expect("append 1");
        append_salvaged_playlist_entry(&path, "seg_00001.ts", 4.25).expect("append 2");

        let content = std::fs::read_to_string(&path).expect("read");
        assert_eq!(content.matches("seg_00001.ts").count(), 1);
        assert!(content.contains("#EXTINF:4.250000,\nseg_00001.ts\n"));
    }
}
