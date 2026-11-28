use crate::signing::safe_key_parts;
use bytes::Bytes;
use http::StatusCode;
use pingora_error::{Error, ErrorType, OrErr, Result};
use pingora_http::ResponseHeader;
use pingora_proxy::Session;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tokio::fs::{self, File};
use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};

const STREAM_CHUNK_SIZE: usize = 64 * 1024;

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

/// Parse single byte-range header (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
pub fn parse_byte_range(header: &str, total_len: u64) -> Option<ByteRange> {
    let trimmed = header.trim();
    let spec = trimmed.strip_prefix("bytes=")?;
    if spec.contains(',') || spec.is_empty() {
        return None;
    }
    if total_len == 0 {
        return Some(ByteRange::Unsatisfiable);
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();
    if start_s.is_empty() && end_s.is_empty() {
        return None;
    }
    if start_s.is_empty() {
        // Suffix range: bytes=-N
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return Some(ByteRange::Unsatisfiable);
        }
        let start = total_len.saturating_sub(suffix);
        return Some(ByteRange::Range(start, total_len - 1));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total_len {
        return Some(ByteRange::Unsatisfiable);
    }
    let end = if end_s.is_empty() {
        total_len - 1
    } else {
        let parsed_end: u64 = end_s.parse().ok()?;
        if parsed_end < start {
            return None;
        }
        parsed_end.min(total_len - 1)
    };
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

    for token in raw.split(',') {
        let mut parts = token.trim().split(';');
        let name = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        let mut q_zero = false;
        for param in parts {
            let p = param.trim().to_ascii_lowercase();
            if let Some(qval) = p.strip_prefix("q=") {
                if let Ok(q) = qval.trim().parse::<f32>() {
                    if q <= 0.0 {
                        q_zero = true;
                    }
                }
            }
        }
        if q_zero {
            continue;
        }
        match name.as_str() {
            "br" => supports_br = true,
            "zstd" => supports_zstd = true,
            "gzip" => supports_gzip = true,
            "*" => {
                supports_br = true;
                supports_zstd = true;
                supports_gzip = true;
            }
            _ => {}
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
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "json" => "application/json; charset=utf-8",
        "woff2" => "font/woff2",
        "ico" => "image/x-icon",
        "txt" | "xml" => "text/plain; charset=utf-8",
        "vtt" => "text/vtt; charset=utf-8",
        "webp" => "image/webp",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "ts" => "video/mp2t",
        "mp4" => "video/mp4",
        "m3u8" => "application/vnd.apple.mpegurl",
        _ => "application/octet-stream",
    }
}

pub fn resolve_under_root(root: &Path, url_path: &str) -> Option<PathBuf> {
    let parts = safe_key_parts(url_path)?;
    let mut pb = root.to_path_buf();
    for part in parts {
        pb.push(part);
    }
    Some(pb)
}

pub fn resolve_key_under_root(root: &Path, clean_key: &str) -> Option<PathBuf> {
    let parts = safe_key_parts(clean_key)?;
    let mut pb = root.to_path_buf();
    for part in parts {
        pb.push(part);
    }
    Some(pb)
}

pub fn apply_security_headers(header: &mut ResponseHeader) -> Result<()> {
    header.remove_header("server");
    header.insert_header("X-Content-Type-Options", "nosniff")?;
    header.insert_header("X-Frame-Options", "DENY")?;
    header.insert_header("Referrer-Policy", "strict-origin-when-cross-origin")?;
    header.insert_header(
        "Permissions-Policy",
        "geolocation=(), camera=(), microphone=(), payment=()",
    )?;
    header.insert_header("X-Permitted-Cross-Domain-Policies", "none")?;
    header.insert_header(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self' https://*.auth0.com; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    )?;
    header.insert_header("Strict-Transport-Security", "max-age=31536000")?;
    Ok(())
}

pub async fn send_json_error(
    session: &mut Session,
    status: StatusCode,
    detail: &str,
    extra_headers: &[(&str, &str)],
) -> Result<()> {
    let escaped = detail.replace('\\', "\\\\").replace('"', "\\\"");
    let body = Bytes::from(format!("{{\"detail\":\"{escaped}\"}}"));
    let mut header = ResponseHeader::build(status, None)?;
    apply_security_headers(&mut header)?;
    header.insert_header("Content-Type", "application/json")?;
    header.insert_header("Content-Length", body.len().to_string())?;
    for (k, v) in extra_headers {
        header.insert_header(k.to_string(), *v)?;
    }
    session
        .write_response_header(Box::new(header), false)
        .await?;
    session.write_response_body(Some(body), true).await?;
    Ok(())
}

pub fn media_cache_control(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "mp4" => "public, max-age=3600, stale-while-revalidate=86400",
        "ts" | "webp" | "jpg" | "jpeg" | "png" => {
            "public, max-age=604800, stale-while-revalidate=86400, immutable"
        }
        _ => "public, max-age=3600",
    }
}

pub struct StaticServeOpts<'a> {
    pub cache_control: &'a str,
    pub allow_precompressed: bool,
    pub add_vary_accept_encoding: bool,
    pub media_source_header: Option<&'a str>,
}

/// Serve a local file cleanly (GET/HEAD, precompressed .br/.zst/.gz, ETag 304, Range 206).
/// Returns Ok(true) if served, Ok(false) if file does not exist.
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
    let accept_enc = session
        .req_header()
        .headers
        .get(http::header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let if_none_match = session
        .req_header()
        .headers
        .get(http::header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let Ok(base_meta) = fs::metadata(disk_path).await else {
        return Ok(false);
    };
    if !base_meta.is_file() {
        return Ok(false);
    }

    let mut chosen_path = disk_path.to_path_buf();
    let mut chosen_meta = base_meta;
    let mut content_encoding: Option<&'static str> = None;

    if opts.allow_precompressed && range_hdr.is_none() {
        for enc in accepted_encodings_ordered(accept_enc.as_deref()) {
            let mut candidate = disk_path.as_os_str().to_os_string();
            candidate.push(enc.ext());
            let candidate_path = PathBuf::from(candidate);
            if let Ok(meta) = fs::metadata(&candidate_path).await {
                if meta.is_file() {
                    chosen_path = candidate_path;
                    chosen_meta = meta;
                    content_encoding = Some(enc.header_value());
                    break;
                }
            }
        }
    }

    let total_len = chosen_meta.len();
    let mtime_secs = chosen_meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let etag = format!("\"{mtime_secs:x}-{total_len:x}\"");

    if let Some(ref inm) = if_none_match {
        if inm.trim() == etag || inm.trim() == "*" {
            let mut header = ResponseHeader::build(StatusCode::NOT_MODIFIED, None)?;
            apply_security_headers(&mut header)?;
            header.insert_header("ETag", etag)?;
            header.insert_header("Cache-Control", opts.cache_control)?;
            if opts.add_vary_accept_encoding || opts.allow_precompressed {
                header.insert_header("Vary", "Accept-Encoding")?;
            }
            session
                .write_response_header(Box::new(header), true)
                .await?;
            return Ok(true);
        }
    }

    let mime = mime_for_path(disk_path);

    let (status, start, end) = if let Some(ref rh) = range_hdr {
        match parse_byte_range(rh, total_len) {
            Some(ByteRange::Unsatisfiable) => {
                let mut header = ResponseHeader::build(StatusCode::RANGE_NOT_SATISFIABLE, None)?;
                apply_security_headers(&mut header)?;
                header.insert_header("Content-Range", format!("bytes */{total_len}"))?;
                header.insert_header("Content-Length", "0")?;
                session
                    .write_response_header(Box::new(header), true)
                    .await?;
                return Ok(true);
            }
            Some(ByteRange::Range(s, e)) => (StatusCode::PARTIAL_CONTENT, s, e),
            None => (
                StatusCode::OK,
                0,
                total_len.saturating_sub(1),
            ),
        }
    } else {
        (StatusCode::OK, 0, total_len.saturating_sub(1))
    };

    let content_len = if total_len == 0 {
        0
    } else {
        end - start + 1
    };

    let mut header = ResponseHeader::build(status, None)?;
    apply_security_headers(&mut header)?;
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
    if opts.add_vary_accept_encoding || opts.allow_precompressed {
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

    let mut file = File::open(&chosen_path)
        .await
        .or_err(ErrorType::ReadError, "failed to open static/media file")?;
    if start > 0 {
        file.seek(SeekFrom::Start(start))
            .await
            .or_err(ErrorType::ReadError, "failed to seek static/media file")?;
    }

    session
        .write_response_header(Box::new(header), false)
        .await?;

    let mut remaining = content_len;
    let mut buf = vec![0u8; STREAM_CHUNK_SIZE];
    while remaining > 0 {
        let to_read = (remaining as usize).min(STREAM_CHUNK_SIZE);
        let n = file
            .read(&mut buf[..to_read])
            .await
            .or_err(ErrorType::ReadError, "failed to read static/media file")?;
        if n == 0 {
            return Error::e_explain(
                ErrorType::ReadError,
                "unexpected EOF while streaming static/media file",
            );
        }
        remaining -= n as u64;
        let is_eof = remaining == 0;
        session
            .write_response_body(Some(Bytes::copy_from_slice(&buf[..n])), is_eof)
            .await?;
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
        assert!(accepted_encodings_ordered(None).is_empty());
    }

    #[test]
    fn test_byte_range_parsing() {
        assert_eq!(parse_byte_range("bytes=0-99", 1000), Some(ByteRange::Range(0, 99)));
        assert_eq!(parse_byte_range("bytes=500-", 1000), Some(ByteRange::Range(500, 999)));
        assert_eq!(parse_byte_range("bytes=-50", 1000), Some(ByteRange::Range(950, 999)));
        assert_eq!(parse_byte_range("bytes=1000-1005", 1000), Some(ByteRange::Unsatisfiable));
        assert_eq!(parse_byte_range("bytes=0-5", 0), Some(ByteRange::Unsatisfiable));
        assert_eq!(parse_byte_range("bytes=50-10", 1000), None);
    }
}
