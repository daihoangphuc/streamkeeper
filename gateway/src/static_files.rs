use crate::signing::safe_key_parts;
use bytes::{Bytes, BytesMut};
use http::StatusCode;
use pingora_error::{Error, ErrorType, OrErr, Result};
use pingora_http::ResponseHeader;
use pingora_proxy::Session;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tokio::fs::{self, File};
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};

const STATIC_STREAM_CHUNK_SIZE: usize = 64 * 1024;
const MEDIA_STREAM_CHUNK_SIZE: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    Br,
    Zstd,
    Gzip,
}

impl Encoding {
    pub fn header_value(self) -> &'static str {
        match self {
            Encoding::Br => "br",
            Encoding::Zstd => "zstd",
            Encoding::Gzip => "gzip",
        }
    }

    pub fn ext(self) -> &'static str {
        match self {
            Encoding::Br => ".br",
            Encoding::Zstd => ".zst",
            Encoding::Gzip => ".gz",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteRange {
    Range(u64, u64),
    Unsatisfiable,
}

fn parse_ascii_u64(raw: &str) -> Option<u64> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    raw.parse::<u64>().ok()
}

/// Parse single byte-range header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
pub fn parse_byte_range(header: &str, total_len: u64) -> Option<ByteRange> {
    let trimmed = header.trim();
    let spec = trimmed.strip_prefix("bytes=")?;
    if spec.contains(',') || spec.is_empty() {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();
    if start_s.is_empty() && end_s.is_empty() {
        return None;
    }
    if start_s.is_empty() {
        // Suffix range: bytes=-N
        let suffix = parse_ascii_u64(end_s)?;
        if total_len == 0 || suffix == 0 {
            return Some(ByteRange::Unsatisfiable);
        }
        let start = total_len.saturating_sub(suffix);
        return Some(ByteRange::Range(start, total_len - 1));
    }
    let start = parse_ascii_u64(start_s)?;
    let parsed_end = if end_s.is_empty() {
        None
    } else {
        let e = parse_ascii_u64(end_s)?;
        if e < start {
            return None;
        }
        Some(e)
    };
    if total_len == 0 || start >= total_len {
        return Some(ByteRange::Unsatisfiable);
    }
    let end = parsed_end.map_or(total_len - 1, |e| e.min(total_len - 1));
    Some(ByteRange::Range(start, end))
}

/// Negotiate supported precompressed encodings in fixed priority order: br -> zstd -> gzip.
pub fn accepted_encodings_ordered(accept_encoding: Option<&str>) -> Vec<Encoding> {
    let Some(raw) = accept_encoding else {
        return Vec::new();
    };
    let mut supports_br = false;
    let mut supports_zstd = false;
    let mut supports_gzip = false;
    let mut disabled_br = false;
    let mut disabled_zstd = false;
    let mut disabled_gzip = false;
    let mut wildcard_allowed = false;

    for token in raw.split(',') {
        let mut parts = token.trim().split(';');
        let name = parts.next().unwrap_or("").trim();
        let mut q_zero = false;
        for param in parts {
            let p = param.trim();
            let pb = p.as_bytes();
            if pb.len() >= 2 && pb[..2].eq_ignore_ascii_case(b"q=") {
                if let Ok(q) = p[2..].trim().parse::<f32>() {
                    if q <= 0.0 {
                        q_zero = true;
                    }
                }
            }
        }
        if name.eq_ignore_ascii_case("br") {
            if q_zero {
                disabled_br = true;
                supports_br = false;
            } else {
                supports_br = true;
            }
        } else if name.eq_ignore_ascii_case("zstd") {
            if q_zero {
                disabled_zstd = true;
                supports_zstd = false;
            } else {
                supports_zstd = true;
            }
        } else if name.eq_ignore_ascii_case("gzip") {
            if q_zero {
                disabled_gzip = true;
                supports_gzip = false;
            } else {
                supports_gzip = true;
            }
        } else if name == "*" {
            wildcard_allowed = !q_zero;
        }
    }

    if wildcard_allowed {
        if !disabled_br {
            supports_br = true;
        }
        if !disabled_zstd {
            supports_zstd = true;
        }
        if !disabled_gzip {
            supports_gzip = true;
        }
    }

    let mut out = Vec::with_capacity(3);
    if supports_br {
        out.push(Encoding::Br);
    }
    if supports_zstd {
        out.push(Encoding::Zstd);
    }
    if supports_gzip {
        out.push(Encoding::Gzip);
    }
    out
}

pub fn mime_for_path(path: &Path) -> &'static str {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return "application/octet-stream";
    };
    if ext.eq_ignore_ascii_case("html") {
        "text/html; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("js") || ext.eq_ignore_ascii_case("mjs") {
        "application/javascript; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("css") {
        "text/css; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("svg") {
        "image/svg+xml"
    } else if ext.eq_ignore_ascii_case("json") {
        "application/json; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("webmanifest") {
        "application/manifest+json; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("woff2") {
        "font/woff2"
    } else if ext.eq_ignore_ascii_case("ico") {
        "image/x-icon"
    } else if ext.eq_ignore_ascii_case("txt") || ext.eq_ignore_ascii_case("xml") {
        "text/plain; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("vtt") {
        "text/vtt; charset=utf-8"
    } else if ext.eq_ignore_ascii_case("webp") {
        "image/webp"
    } else if ext.eq_ignore_ascii_case("jpg") || ext.eq_ignore_ascii_case("jpeg") {
        "image/jpeg"
    } else if ext.eq_ignore_ascii_case("png") {
        "image/png"
    } else if ext.eq_ignore_ascii_case("ts") {
        "video/mp2t"
    } else if ext.eq_ignore_ascii_case("m4s") {
        "video/iso.segment"
    } else if ext.eq_ignore_ascii_case("mp4") {
        "video/mp4"
    } else if ext.eq_ignore_ascii_case("m3u8") {
        "application/vnd.apple.mpegurl"
    } else {
        "application/octet-stream"
    }
}

pub fn resolve_under_root(root: &Path, key_or_path: &str) -> Option<PathBuf> {
    let parts = safe_key_parts(key_or_path)?;
    let mut pb = root.to_path_buf();
    for part in parts {
        pb.push(part);
    }
    Some(pb)
}

pub fn apply_security_headers(header: &mut ResponseHeader, strict_csp: bool) -> Result<()> {
    header.remove_header("server");
    header.insert_header("X-Content-Type-Options", "nosniff")?;
    header.insert_header("X-Frame-Options", "DENY")?;
    header.insert_header("Referrer-Policy", "strict-origin-when-cross-origin")?;
    header.insert_header(
        "Permissions-Policy",
        "geolocation=(), camera=(), microphone=(), payment=()",
    )?;
    header.insert_header("X-Permitted-Cross-Domain-Policies", "none")?;
    header.insert_header("Cross-Origin-Opener-Policy", "same-origin-allow-popups")?;
    header.insert_header("Cross-Origin-Resource-Policy", "same-site")?;
    if strict_csp {
        header.insert_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self' 'sha256-45bz6PLH4lg2bQ4R1jojU3+ajHeI4X9B+7tHixF44AM=' https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' https://cloudflareinsights.com; font-src 'self' data:; frame-src 'self' https://challenges.cloudflare.com https://ad.a-ads.com https://acceptable.a-ads.com https://www.youtube-nocookie.com; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        )?;
    }
    header.insert_header(
        "Strict-Transport-Security",
        "max-age=31536000; includeSubDomains",
    )?;
    Ok(())
}

fn escape_json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write as _;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

pub async fn send_json_error(
    session: &mut Session,
    status: StatusCode,
    detail: &str,
    extra_headers: &[(&str, &str)],
) -> Result<()> {
    // Disable HTTP/1.1 keep-alive on error responses so Pingora does not stall
    // draining an attacker-controlled oversized/chunked request body after 413/4xx.
    session.set_keepalive(None);
    let escaped = escape_json_str(detail);
    let body = Bytes::from(format!("{{\"detail\":\"{escaped}\"}}"));
    let mut header = ResponseHeader::build(status, None)?;
    apply_security_headers(&mut header, true)?;
    header.insert_header("Content-Type", "application/json")?;
    header.insert_header("Content-Length", body.len().to_string())?;
    header.insert_header("Cache-Control", "no-store")?;
    for (k, v) in extra_headers {
        header.insert_header(k.to_string(), *v)?;
    }
    session
        .write_response_header(Box::new(header), false)
        .await?;
    session.write_response_body(Some(body), true).await?;
    Ok(())
}

pub async fn send_json_body(
    session: &mut Session,
    status: StatusCode,
    json_body: &'static str,
    is_head: bool,
) -> Result<()> {
    let body = Bytes::from_static(json_body.as_bytes());
    let mut header = ResponseHeader::build(status, None)?;
    apply_security_headers(&mut header, true)?;
    header.insert_header("Content-Type", "application/json")?;
    header.insert_header("Content-Length", body.len().to_string())?;
    header.insert_header("Cache-Control", "no-store")?;
    if is_head {
        session
            .write_response_header(Box::new(header), true)
            .await?;
        return Ok(());
    }
    session
        .write_response_header(Box::new(header), false)
        .await?;
    session.write_response_body(Some(body), true).await?;
    Ok(())
}

fn is_hls_init_filename(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_ascii_lowercase();
    if lower == "init.mp4" {
        return true;
    }
    let Some(rest) = lower.strip_prefix("init_") else {
        return false;
    };
    let Some(digits) = rest.strip_suffix(".mp4") else {
        return false;
    };
    (5..=8).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
}

pub fn media_cache_control(path: &Path, exp_unix: Option<i64>, now_unix: i64) -> String {
    // Cache lifetime never outlives the signed URL that authorized it.
    let remaining = exp_unix.map(|exp| (exp - now_unix).max(0)).unwrap_or(0);
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return format!("private, max-age={}", remaining.min(3600));
    };
    let (cap, immutable) = if ext.eq_ignore_ascii_case("mp4") {
        if is_hls_init_filename(path) {
            (604800, true)
        } else {
            (3600, false)
        }
    } else if ext.eq_ignore_ascii_case("ts")
        || ext.eq_ignore_ascii_case("m4s")
        || ext.eq_ignore_ascii_case("webp")
        || ext.eq_ignore_ascii_case("jpg")
        || ext.eq_ignore_ascii_case("jpeg")
        || ext.eq_ignore_ascii_case("png")
    {
        (604800, true)
    } else {
        (3600, false)
    };
    let max_age = remaining.min(cap);
    if immutable && max_age > 0 {
        format!("private, max-age={max_age}, immutable")
    } else {
        format!("private, max-age={max_age}")
    }
}

pub struct StaticServeOpts<'a> {
    pub cache_control: &'a str,
    pub allow_precompressed: bool,
    pub media_source_header: Option<&'a str>,
    pub allowed_root: Option<&'a Path>,
    pub raw_root: &'a Path,
}

async fn open_contained_file(
    path: &Path,
    allowed_root: Option<&Path>,
    raw_root: &Path,
) -> Option<(File, std::fs::Metadata)> {
    // Fail-closed symlink containment: canonicalize root on-demand if it did not
    // exist at startup, and open the canonicalized target path directly.
    let owned_root;
    let root = match allowed_root {
        Some(r) => r,
        None => {
            owned_root = fs::canonicalize(raw_root).await.ok()?;
            owned_root.as_path()
        }
    };
    let canon = fs::canonicalize(path).await.ok()?;
    if !canon.starts_with(root) {
        return None;
    }
    let file = match File::open(&canon).await {
        Ok(f) => f,
        Err(e) if e.kind() == ErrorKind::NotFound => return None,
        Err(_) => return None,
    };
    let meta = file.metadata().await.ok()?;
    if !meta.is_file() {
        return None;
    }
    Some((file, meta))
}

fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    let trimmed = if_none_match.trim();
    if trimmed == "*" {
        return true;
    }
    trimmed.split(',').any(|item| {
        let candidate = item.trim();
        let stripped = candidate.strip_prefix("W/").unwrap_or(candidate);
        stripped == etag
    })
}

/// Finding 9: a cache HIT must refresh recency so the API's LRU eviction
/// (max(atime, mtime)) never evicts a hot segment. atime ONLY - mtime stays
/// untouched so the ETag ("mtime-len") remains stable. Best-effort.
fn refresh_cache_recency(file: &std::fs::File) {
    let times = std::fs::FileTimes::new().set_accessed(std::time::SystemTime::now());
    let _ = file.set_times(times);
}
/// Serve a local file cleanly (GET/HEAD, precompressed .br/.zst/.gz, ETag 304, Range 206).
/// Opens the file descriptor first and reads `fstat` from it so concurrent cache evictions
/// fall back cleanly (`Ok(false)`) instead of failing with a TOCTOU 502 error.
/// Returns Ok(true) if served, Ok(false) if file does not exist or escapes `allowed_root`.
pub async fn serve_file(
    session: &mut Session,
    disk_path: &Path,
    opts: StaticServeOpts<'_>,
) -> Result<bool> {
    let is_head = session.req_header().method == http::Method::HEAD;
    let range_hdr = session
        .req_header()
        .headers
        .get(http::header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let accept_enc = if opts.allow_precompressed && range_hdr.is_none() {
        session
            .req_header()
            .headers
            .get(http::header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    } else {
        None
    };

    let mut chosen: Option<(File, std::fs::Metadata, Option<&'static str>)> = None;

    if let Some(ref enc_hdr) = accept_enc {
        for enc in accepted_encodings_ordered(Some(enc_hdr)) {
            let mut candidate = disk_path.as_os_str().to_os_string();
            candidate.push(enc.ext());
            let candidate_path = PathBuf::from(candidate);
            if let Some((file, meta)) =
                open_contained_file(&candidate_path, opts.allowed_root, opts.raw_root).await
            {
                chosen = Some((file, meta, Some(enc.header_value())));
                break;
            }
        }
    }

    let (mut file, chosen_meta, content_encoding) = match chosen {
        Some(pair) => pair,
        None => match open_contained_file(disk_path, opts.allowed_root, opts.raw_root).await {
            Some((file, meta)) => (file, meta, None),
            None => return Ok(false),
        },
    };
    // Finding 9: refresh atime on every cache hit (200/206/304/HEAD) so the
    // API LRU (max(atime, mtime)) keeps hot segments. mtime is untouched.
    if let Ok(dup) = file.try_clone().await {
        refresh_cache_recency(&dup.into_std().await);
    }

    let total_len = chosen_meta.len();
    let mtime_secs = chosen_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let etag = format!("\"{mtime_secs:x}-{total_len:x}\"");

    let inm_matched = session
        .req_header()
        .headers
        .get(http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|inm| etag_matches(inm, &etag));

    if inm_matched {
        let mut header = ResponseHeader::build(StatusCode::NOT_MODIFIED, None)?;
        apply_security_headers(&mut header, true)?;
        header.insert_header("ETag", etag)?;
        header.insert_header("Cache-Control", opts.cache_control)?;
        if opts.allow_precompressed {
            header.insert_header("Vary", "Accept-Encoding")?;
        }
        session
            .write_response_header(Box::new(header), true)
            .await?;
        return Ok(true);
    }

    let mime = mime_for_path(disk_path);

    let (status, start, end) = if let Some(ref rh) = range_hdr {
        match parse_byte_range(rh, total_len) {
            Some(ByteRange::Unsatisfiable) => {
                let mut header = ResponseHeader::build(StatusCode::RANGE_NOT_SATISFIABLE, None)?;
                apply_security_headers(&mut header, true)?;
                header.insert_header("Content-Range", format!("bytes */{total_len}"))?;
                header.insert_header("Content-Length", "0")?;
                session
                    .write_response_header(Box::new(header), true)
                    .await?;
                return Ok(true);
            }
            Some(ByteRange::Range(s, e)) => (StatusCode::PARTIAL_CONTENT, s, e),
            None => (StatusCode::OK, 0, total_len.saturating_sub(1)),
        }
    } else {
        (StatusCode::OK, 0, total_len.saturating_sub(1))
    };

    let content_len = if total_len == 0 { 0 } else { end - start + 1 };

    let mut header = ResponseHeader::build(status, None)?;
    apply_security_headers(&mut header, true)?;
    header.insert_header("Content-Type", mime)?;
    header.insert_header("Content-Length", content_len.to_string())?;
    header.insert_header("Accept-Ranges", "bytes")?;
    header.insert_header("Cache-Control", opts.cache_control)?;
    header.insert_header("ETag", etag)?;
    if let Ok(mtime) = chosen_meta.modified() {
        header.insert_header("Last-Modified", httpdate::fmt_http_date(mtime))?;
    }
    if let Some(enc) = content_encoding {
        header.insert_header("Content-Encoding", enc)?;
    }
    if opts.allow_precompressed {
        header.insert_header("Vary", "Accept-Encoding")?;
    }
    if status == StatusCode::PARTIAL_CONTENT {
        header.insert_header("Content-Range", format!("bytes {start}-{end}/{total_len}"))?;
    }
    if let Some(src) = opts.media_source_header {
        header.insert_header("X-StreamKeeper-Media-Source", src)?;
    }

    if is_head || content_len == 0 {
        session
            .write_response_header(Box::new(header), true)
            .await?;
        return Ok(true);
    }

    if start > 0 {
        file.seek(SeekFrom::Start(start))
            .await
            .or_err(ErrorType::ReadError, "failed to seek static/media file")?;
    }

    session
        .write_response_header(Box::new(header), false)
        .await?;

    let chunk_size = if opts.media_source_header.is_some() {
        MEDIA_STREAM_CHUNK_SIZE
    } else {
        STATIC_STREAM_CHUNK_SIZE
    };
    let mut remaining = content_len;
    let initial_cap = remaining.min(chunk_size as u64) as usize;
    let mut buf = BytesMut::with_capacity(initial_cap);
    while remaining > 0 {
        let to_read = remaining.min(chunk_size as u64) as usize;
        if buf.capacity() < to_read {
            buf.reserve(to_read);
        }
        let n = {
            let mut limited = (&mut file).take(to_read as u64);
            limited
                .read_buf(&mut buf)
                .await
                .or_err(ErrorType::ReadError, "failed to read static/media file")?
        };
        if n == 0 {
            return Error::e_explain(
                ErrorType::ReadError,
                "unexpected EOF while streaming static/media file",
            );
        }
        remaining -= n as u64;
        let is_eof = remaining == 0;
        let chunk = buf.split().freeze();
        session.write_response_body(Some(chunk), is_eof).await?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_precompressed_order_matches_caddy_contract() {
        assert_eq!(
            accepted_encodings_ordered(Some("gzip, deflate, br, zstd")),
            vec![Encoding::Br, Encoding::Zstd, Encoding::Gzip]
        );
        assert_eq!(
            accepted_encodings_ordered(Some("gzip, zstd;q=0.8")),
            vec![Encoding::Zstd, Encoding::Gzip]
        );
        assert_eq!(
            accepted_encodings_ordered(Some("br;q=0, gzip")),
            vec![Encoding::Gzip]
        );
        assert_eq!(
            accepted_encodings_ordered(Some("*, br;q=0")),
            vec![Encoding::Zstd, Encoding::Gzip]
        );
        assert!(accepted_encodings_ordered(None).is_empty());
    }

    #[test]
    fn test_byte_range_parsing() {
        assert_eq!(
            parse_byte_range("bytes=0-99", 1000),
            Some(ByteRange::Range(0, 99))
        );
        assert_eq!(
            parse_byte_range("bytes=500-", 1000),
            Some(ByteRange::Range(500, 999))
        );
        assert_eq!(
            parse_byte_range("bytes=-50", 1000),
            Some(ByteRange::Range(950, 999))
        );
        assert_eq!(
            parse_byte_range("bytes=1000-1005", 1000),
            Some(ByteRange::Unsatisfiable)
        );
        assert_eq!(
            parse_byte_range("bytes=0-5", 0),
            Some(ByteRange::Unsatisfiable)
        );
        assert_eq!(parse_byte_range("bytes=50-10", 1000), None);
        assert_eq!(parse_byte_range("bytes=+0-99", 1000), None);
        assert_eq!(parse_byte_range("bytes=-+50", 1000), None);
    }

    #[test]
    fn test_weak_and_list_etag_matching() {
        let etag = "\"65a0-100\"";
        assert!(etag_matches("\"65a0-100\"", etag));
        assert!(etag_matches("W/\"65a0-100\"", etag));
        assert!(etag_matches("\"other\", W/\"65a0-100\"", etag));
        assert!(etag_matches("*", etag));
        assert!(!etag_matches("\"other\"", etag));
    }

    #[test]
    fn test_cache_hit_refreshes_atime_not_mtime() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path().join("seg_00000.ts");
        std::fs::write(&p, b"payload").expect("write");
        let f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&p)
            .expect("open");
        let old = UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        let old_times = std::fs::FileTimes::new()
            .set_accessed(old)
            .set_modified(old);
        f.set_times(old_times).expect("set old times");
        let mtime_before = f.metadata().expect("meta").modified().expect("mtime");
        refresh_cache_recency(&f);
        let meta = f.metadata().expect("meta2");
        assert!(meta.accessed().expect("atime") > old);
        assert_eq!(meta.modified().expect("mtime2"), mtime_before);
    }
    #[test]
    fn test_webmanifest_mime_type() {
        assert_eq!(
            mime_for_path(Path::new("manifest.webmanifest")),
            "application/manifest+json; charset=utf-8"
        );
        assert_eq!(
            mime_for_path(Path::new("APP.WEBMANIFEST")),
            "application/manifest+json; charset=utf-8"
        );
    }
}
