//! Direct TikTok & external Cloudflare Worker stream resolution for Edge Worker.
//!
//! Security invariant: NEVER send the master `x-node-auth` credential to TikTok
//! APIs or third-party resolver URLs. All external calls MUST use `public_client`
//! constructed via [`build_public_client`] with zero internal auth headers.

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use reqwest::header::{HeaderMap, HeaderValue, REFERER, USER_AGENT};
use serde_json::Value;
use tracing::{debug, warn};

use crate::api_types::StreamCandidate;
use crate::config::{BROWSER_USER_AGENT, MAX_HTML_BODY_BYTES, MAX_JSON_BODY_BYTES};
use crate::error::{EdgeError, Result};

const TIKTOK_WEBCAST_BASE: &str = "https://webcast.tiktok.com";
const TIKTOK_WEB_BASE: &str = "https://www.tiktok.com";

/// Build a dedicated external HTTP client guaranteed free of Master credentials.
pub fn build_public_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(5))
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(12))
        .pool_max_idle_per_host(4)
        .tcp_keepalive(Duration::from_secs(30))
        .build()
        .map_err(|source| EdgeError::Http {
            context: "build_public_client",
            source,
        })
}

/// Shared no-redirect client used for Worker Resolver requests so `X-Resolver-Key`
/// can never leak across HTTP 3xx redirects.
fn no_redirect_resolver_client() -> Option<&'static reqwest::Client> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(8))
                .timeout(Duration::from_secs(15))
                .pool_max_idle_per_host(4)
                .tcp_keepalive(Duration::from_secs(30))
                .build()
                .ok()
        })
        .as_ref()
}

fn is_safe_tiktok_username(username: &str) -> bool {
    !username.is_empty()
        && username.len() <= 64
        && username
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_')
}

fn public_tiktok_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    if let Ok(ua) = HeaderValue::from_str(BROWSER_USER_AGENT) {
        headers.insert(USER_AGENT, ua);
    }
    headers.insert(REFERER, HeaderValue::from_static("https://www.tiktok.com/"));
    headers
}

/// Read an HTTP response body into UTF-8 text while strictly capping total bytes in RAM.
pub async fn read_bounded_text(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> std::result::Result<String, reqwest::Error> {
    let mut buf = Vec::with_capacity(8192.min(max_bytes));
    while let Some(chunk) = resp.chunk().await? {
        let remaining = max_bytes.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        let take = chunk.len().min(remaining);
        buf.extend_from_slice(&chunk[..take]);
        if buf.len() >= max_bytes {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn map_flv_quality(key: &str) -> &'static str {
    match key {
        "FULL_HD1" | "ORIGIN" => "source",
        "HD1" => "fhd",
        "SD2" => "hd",
        "SD1" => "sd",
        "AUDIO" => "audio_only",
        _ => "sd",
    }
}

fn map_sdk_quality(key: &str) -> &'static str {
    match key.to_ascii_lowercase().as_str() {
        "origin" | "uhd" => "source",
        "hd" => "fhd",
        "sd" => "hd",
        "ld" => "sd",
        "ao" => "audio_only",
        _ => "sd",
    }
}

fn quality_rank(quality: &str) -> u8 {
    match quality {
        "source" => 0,
        "fhd" => 1,
        "hd" => 2,
        "sd" => 3,
        "audio_only" => 4,
        _ => 5,
    }
}

/// Parse TikTok `stream_url` JSON object while preserving quality tiers and deduplicating.
pub fn extract_candidates_from_stream_url_data(stream_data: &Value) -> Vec<StreamCandidate> {
    let Some(stream) = stream_data.as_object() else {
        return Vec::new();
    };

    let mut raw: Vec<StreamCandidate> = Vec::new();

    if let Some(flv_map) = stream.get("flv_pull_url").and_then(Value::as_object) {
        for (key, url_val) in flv_map {
            if let Some(url) = url_val.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                raw.push(StreamCandidate {
                    url: url.to_owned(),
                    protocol: "flv".to_owned(),
                    quality: map_flv_quality(key).to_owned(),
                });
            }
        }
    }

    if let Some(hls_url) = stream
        .get("hls_pull_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        raw.push(StreamCandidate {
            url: hls_url.to_owned(),
            protocol: "hls".to_owned(),
            quality: "source".to_owned(),
        });
    }

    if let Some(raw_sdk) = stream
        .get("live_core_sdk_data")
        .and_then(|v| v.get("pull_data"))
        .and_then(|v| v.get("stream_data"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(parsed) = serde_json::from_str::<Value>(raw_sdk) {
            if let Some(data_map) = parsed.get("data").and_then(Value::as_object) {
                for (qkey, entry) in data_map {
                    if let Some(main) = entry.get("main").and_then(Value::as_object) {
                        let quality = map_sdk_quality(qkey);
                        if let Some(flv) = main
                            .get("flv")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            raw.push(StreamCandidate {
                                url: flv.to_owned(),
                                protocol: "flv".to_owned(),
                                quality: quality.to_owned(),
                            });
                        }
                        if let Some(hls) = main
                            .get("hls")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            raw.push(StreamCandidate {
                                url: hls.to_owned(),
                                protocol: "hls".to_owned(),
                                quality: quality.to_owned(),
                            });
                        }
                    }
                }
            }
        }
    }

    // Deduplicate by (quality, protocol) AND by URL (exact parity with Python parsers)
    let mut seen_sig: HashSet<(String, String)> = HashSet::new();
    let mut seen_urls: HashSet<String> = HashSet::new();
    let mut out: Vec<StreamCandidate> = Vec::with_capacity(raw.len());

    // Sort deterministically by quality tier (source > fhd > hd > sd > audio_only) & FLV first
    raw.sort_by_key(|c| {
        (
            quality_rank(&c.quality),
            if c.is_flv() { 0_u8 } else { 1_u8 },
        )
    });

    for cand in raw {
        let sig = (cand.quality.clone(), cand.protocol.clone());
        if seen_sig.insert(sig) && seen_urls.insert(cand.url.clone()) {
            out.push(cand);
        }
    }
    out
}

/// Recursively locate nested `stream_url` or `streamUrl` objects inside embedded page JSON.
fn search_nested_stream_url(obj: &Value, depth: usize) -> Option<&Value> {
    if depth > 24 {
        return None;
    }
    match obj {
        Value::Object(map) => {
            if let Some(v) = map.get("stream_url").filter(|v| v.is_object()) {
                return Some(v);
            }
            if let Some(v) = map.get("streamUrl").filter(|v| v.is_object()) {
                return Some(v);
            }
            for value in map.values() {
                if let Some(found) = search_nested_stream_url(value, depth + 1) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(arr) => {
            for item in arr {
                if let Some(found) = search_nested_stream_url(item, depth + 1) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

fn room_id_of(val: Option<&Value>) -> Option<String> {
    let raw = match val? {
        Value::String(s) => s.trim().to_owned(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    if raw.is_empty() || raw == "0" || raw == "None" {
        None
    } else {
        Some(raw)
    }
}

fn room_id_regexes() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        const RAW: &[&str] = &[
            r#""roomId"[ \t\r\n]*:[ \t\r\n]*"([0-9]{6,})""#,
            r#""roomId"[ \t\r\n]*:[ \t\r\n]*([0-9]{6,})"#,
            r#""room_id"[ \t\r\n]*:[ \t\r\n]*"([0-9]{6,})""#,
            r#""room_id"[ \t\r\n]*:[ \t\r\n]*([0-9]{6,})"#,
            r"room_id=([0-9]{6,})",
            r"roomId=([0-9]{6,})",
            r#""liveRoomId"[ \t\r\n]*:[ \t\r\n]*"([0-9]{6,})""#,
            r#""liveRoomId"[ \t\r\n]*:[ \t\r\n]*([0-9]{6,})"#,
            r"/live/([0-9]{15,})",
            r"live\.tiktok\.com/([0-9]{15,})",
        ];
        RAW.iter().filter_map(|p| Regex::new(p).ok()).collect()
    })
}

fn script_tag_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?s)<script[^>]*>(.*?)</script>").ok())
        .as_ref()
}

fn universal_data_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?s)<script[ \t\r\n]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>(.*?)</script>"#,
        )
        .ok()
    })
    .as_ref()
}

fn sigi_state_regex() -> Option<&'static Regex> {
    static RE: OnceLock<Option<Regex>> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?s)<script[ \t\r\n]+id="SIGI_STATE"[^>]*>(.*?)</script>"#).ok()
    })
    .as_ref()
}

/// Extract numeric TikTok `room_id` from live/profile HTML or embedded JSON blobs.
pub fn extract_room_id_from_html(html: &str) -> Option<String> {
    if html.is_empty() {
        return None;
    }
    for pat in room_id_regexes() {
        if let Some(caps) = pat.captures(html) {
            if let Some(m) = caps.get(1) {
                let s = m.as_str();
                if !s.is_empty() && s != "0" {
                    return Some(s.to_owned());
                }
            }
        }
    }

    if let Some(re) = universal_data_regex() {
        if let Some(caps) = re.captures(html) {
            if let Some(body) = caps.get(1) {
                if let Ok(data) = serde_json::from_str::<Value>(body.as_str()) {
                    let scope = data.get("__DEFAULT_SCOPE__");
                    if let Some(ud) = scope.and_then(|s| s.get("webapp.user-detail")) {
                        let live_info = ud.get("liveRoom").or_else(|| ud.get("user"));
                        if let Some(rid) = room_id_of(
                            live_info.and_then(|li| li.get("roomId").or_else(|| li.get("room_id"))),
                        ) {
                            return Some(rid);
                        }
                    }
                    if let Some(ld) = scope.and_then(|s| s.get("webapp.live-detail")) {
                        let lri = ld.get("liveRoomInfo");
                        if let Some(rid) = room_id_of(
                            lri.and_then(|li| li.get("roomId").or_else(|| li.get("room_id"))),
                        ) {
                            return Some(rid);
                        }
                    }
                }
            }
        }
    }

    if let Some(re) = sigi_state_regex() {
        if let Some(caps) = re.captures(html) {
            if let Some(body) = caps.get(1) {
                if let Ok(sigi) = serde_json::from_str::<Value>(body.as_str()) {
                    let rid = room_id_of(
                        sigi.get("LiveRoom")
                            .and_then(|lr| lr.get("liveRoomUserInfo"))
                            .and_then(|u| u.get("user"))
                            .and_then(|u| u.get("roomId")),
                    );
                    if rid.is_some() {
                        return rid;
                    }
                }
            }
        }
    }

    None
}

/// Extract ordered FLV/HLS candidates from Cloudflare Worker Resolver v2 (`stream_urls`) or v1 (`stream_url`).
pub fn parse_worker_candidates(data: &Value) -> Vec<StreamCandidate> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut cands: Vec<StreamCandidate> = Vec::new();

    if let Some(arr) = data.get("stream_urls").and_then(Value::as_array) {
        for entry in arr {
            let Some(obj) = entry.as_object() else {
                continue;
            };
            let Some(url) = obj
                .get("url")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if !seen.insert(url.to_owned()) {
                continue;
            }
            let protocol = obj
                .get("protocol")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_ascii_lowercase)
                .unwrap_or_else(|| {
                    if url.contains(".m3u8") {
                        "hls".to_owned()
                    } else {
                        "flv".to_owned()
                    }
                });
            let quality = obj
                .get("quality")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("source")
                .to_owned();

            cands.push(StreamCandidate {
                url: url.to_owned(),
                protocol,
                quality,
            });
        }
    }

    if let Some(single_url) = data
        .get("stream_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if seen.insert(single_url.to_owned()) {
            cands.push(StreamCandidate {
                url: single_url.to_owned(),
                protocol: if single_url.contains(".m3u8") {
                    "hls".to_owned()
                } else {
                    "flv".to_owned()
                },
                quality: "source".to_owned(),
            });
        }
    }

    cands
}

/// Query one or comma-separated external Cloudflare Worker resolvers without leaking `x-node-auth`.
///
/// Returns `(candidates, resolved_room_id, is_live_opt)`.
pub async fn resolve_candidates_via_worker_url(
    public_client: &reqwest::Client,
    resolver_url: &str,
    username: &str,
    room_id: Option<&str>,
    resolver_key: &str,
    nocache: bool,
) -> (Vec<StreamCandidate>, Option<String>, Option<bool>) {
    let urls: Vec<&str> = resolver_url
        .split(',')
        .map(|u| u.trim().trim_end_matches('/'))
        .filter(|u| !u.is_empty())
        .collect();
    let clean_user = username.trim().trim_start_matches('@').trim();
    let initial_room = room_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    if urls.is_empty() || clean_user.is_empty() {
        return (Vec::new(), initial_room, None);
    }

    let mut params: Vec<(&str, &str)> = vec![("username", clean_user)];
    if let Some(ref rid) = initial_room {
        params.push(("room_id", rid.as_str()));
    }
    if nocache {
        params.push(("nocache", "1"));
    }

    let clean_key = resolver_key.trim();
    let resolver_http = no_redirect_resolver_client().unwrap_or(public_client);

    for base_url in urls {
        let target_url = format!("{base_url}/");
        let mut req = resolver_http
            .get(&target_url)
            .query(&params)
            .timeout(Duration::from_secs(15));
        if !clean_key.is_empty() {
            req = req.header("X-Resolver-Key", clean_key);
        }

        match req.send().await {
            Ok(resp) => {
                if !resp.status().is_success() {
                    continue;
                }
                let Ok(body) = read_bounded_text(resp, MAX_JSON_BODY_BYTES).await else {
                    continue;
                };
                let Ok(payload) = serde_json::from_str::<Value>(&body) else {
                    continue;
                };
                if !payload.is_object() {
                    continue;
                }
                let cands = parse_worker_candidates(&payload);
                let resolved_room =
                    room_id_of(payload.get("room_id")).or_else(|| initial_room.clone());
                let is_live = match payload.get("is_live") {
                    Some(v) => Some(v.as_bool().unwrap_or(false)),
                    None => (!cands.is_empty()).then_some(true),
                };
                if !cands.is_empty() || is_live == Some(false) {
                    return (cands, resolved_room, is_live);
                }
            }
            Err(err) => {
                warn!(error = %err, "resolve_stream_url_error");
            }
        }
    }

    (Vec::new(), initial_room, None)
}

/// Convenience wrapper returning only the highest-priority candidate from Cloudflare Worker resolver.
pub async fn resolve_via_worker_url(
    public_client: &reqwest::Client,
    resolver_url: &str,
    username: &str,
    resolver_key: &str,
) -> Option<StreamCandidate> {
    let (cands, _, _) = resolve_candidates_via_worker_url(
        public_client,
        resolver_url,
        username,
        None,
        resolver_key,
        false,
    )
    .await;
    cands.into_iter().next()
}

async fn fetch_webcast_candidates(
    public_client: &reqwest::Client,
    webcast_base: &str,
    room_id: &str,
) -> Vec<StreamCandidate> {
    let url = format!("{webcast_base}/webcast/room/info/");
    let resp = match public_client
        .get(&url)
        .query(&[("aid", "1988"), ("room_id", room_id)])
        .headers(public_tiktok_headers())
        .timeout(Duration::from_secs(10))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            debug!(error = %err, "direct_webcast_info_error");
            return Vec::new();
        }
    };

    if !resp.status().is_success() {
        return Vec::new();
    }
    let Ok(body) = read_bounded_text(resp, MAX_JSON_BODY_BYTES).await else {
        return Vec::new();
    };
    let Ok(payload) = serde_json::from_str::<Value>(&body) else {
        return Vec::new();
    };
    match payload.get("data").and_then(|d| d.get("stream_url")) {
        Some(stream_data) => extract_candidates_from_stream_url_data(stream_data),
        None => Vec::new(),
    }
}

/// Resolve TikTok live stream URLs directly using the edge node's clean IP.
pub async fn resolve_tiktok_direct(
    public_client: &reqwest::Client,
    username: &str,
    room_id: Option<&str>,
) -> (Vec<StreamCandidate>, Option<String>) {
    resolve_tiktok_direct_with_bases(
        public_client,
        username,
        room_id,
        TIKTOK_WEBCAST_BASE,
        TIKTOK_WEB_BASE,
    )
    .await
}

/// Internal testable entrypoint allowing mock base URLs in unit/integration tests.
pub async fn resolve_tiktok_direct_with_bases(
    public_client: &reqwest::Client,
    username: &str,
    room_id: Option<&str>,
    webcast_base: &str,
    web_base: &str,
) -> (Vec<StreamCandidate>, Option<String>) {
    let mut resolved_room_id = room_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    // Step 1: webcast/room/info when room_id is already known
    if let Some(ref rid) = resolved_room_id {
        let cands = fetch_webcast_candidates(public_client, webcast_base, rid).await;
        if !cands.is_empty() {
            return (cands, resolved_room_id);
        }
    }

    let clean_user = username.trim().trim_start_matches('@').trim();
    if !is_safe_tiktok_username(clean_user) {
        return (Vec::new(), resolved_room_id);
    }

    // Step 2: api-live/user/room by uniqueId
    let api_live_url = format!("{web_base}/api-live/user/room/");
    match public_client
        .get(&api_live_url)
        .query(&[
            ("aid", "1988"),
            ("sourceType", "54"),
            ("uniqueId", clean_user),
        ])
        .headers(public_tiktok_headers())
        .timeout(Duration::from_secs(10))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            if let Ok(body) = read_bounded_text(resp, MAX_JSON_BODY_BYTES).await {
                if let Ok(payload) = serde_json::from_str::<Value>(&body) {
                    let data = payload.get("data");
                    let parsed_rid = room_id_of(
                        data.and_then(|d| d.get("user"))
                            .and_then(|u| u.get("roomId")),
                    )
                    .or_else(|| {
                        room_id_of(
                            data.and_then(|d| d.get("liveRoom"))
                                .and_then(|lr| lr.get("roomId")),
                        )
                    });

                    if let Some(rid) = parsed_rid {
                        resolved_room_id = Some(rid.clone());
                        let cands =
                            fetch_webcast_candidates(public_client, webcast_base, &rid).await;
                        if !cands.is_empty() {
                            return (cands, resolved_room_id);
                        }
                    }

                    if let Some(stream_url) = data
                        .and_then(|d| d.get("liveRoom"))
                        .and_then(|lr| lr.get("streamUrl"))
                        .filter(|v| v.is_object())
                    {
                        let cands = extract_candidates_from_stream_url_data(stream_url);
                        if !cands.is_empty() {
                            return (cands, resolved_room_id);
                        }
                    }
                }
            }
        }
        Ok(_) => {}
        Err(err) => {
            debug!(error = %err, "direct_api_live_user_room_error");
        }
    }

    // Step 3: Scrape public live & profile HTML with strictly bounded 512 KiB reader
    let pages = [
        format!("{web_base}/@{clean_user}/live"),
        format!("{web_base}/@{clean_user}"),
    ];
    for url in &pages {
        let resp = match public_client
            .get(url)
            .headers(public_tiktok_headers())
            .timeout(Duration::from_secs(12))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            Ok(_) => continue,
            Err(err) => {
                debug!(url = %url, error = %err, "direct_scrape_live_html_error");
                continue;
            }
        };

        let Ok(html) = read_bounded_text(resp, MAX_HTML_BODY_BYTES).await else {
            continue;
        };

        if let Some(script_re) = script_tag_regex() {
            for caps in script_re.captures_iter(&html) {
                let Some(s_text) = caps.get(1).map(|m| m.as_str().trim()) else {
                    continue;
                };
                if !s_text.contains("streamData") && !s_text.contains("liveRoom") {
                    continue;
                }
                if let Ok(blob) = serde_json::from_str::<Value>(s_text) {
                    if let Some(s_found) = search_nested_stream_url(&blob, 0) {
                        let cands = extract_candidates_from_stream_url_data(s_found);
                        if !cands.is_empty() {
                            return (cands, resolved_room_id);
                        }
                    }
                }
            }
        }

        if let Some(extracted_id) = extract_room_id_from_html(&html) {
            resolved_room_id = Some(extracted_id.clone());
            let cands = fetch_webcast_candidates(public_client, webcast_base, &extracted_id).await;
            if !cands.is_empty() {
                return (cands, resolved_room_id);
            }
            break;
        }
    }

    (Vec::new(), resolved_room_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn extract_candidates_parses_flv_hls_and_sdk_data() {
        let sdk_json = json!({
            "data": {
                "origin": {
                    "main": {
                        "flv": "https://cdn.example.com/origin.flv",
                        "hls": "https://cdn.example.com/origin.m3u8"
                    }
                },
                "hd": {
                    "main": {
                        "flv": "https://cdn.example.com/hd.flv"
                    }
                }
            }
        })
        .to_string();

        let stream_data = json!({
            "flv_pull_url": {
                "SD1": "https://cdn.example.com/sd.flv",
                "FULL_HD1": "https://cdn.example.com/full_hd.flv"
            },
            "hls_pull_url": "https://cdn.example.com/top.m3u8",
            "live_core_sdk_data": {
                "pull_data": {
                    "stream_data": sdk_json
                }
            }
        });

        let cands = extract_candidates_from_stream_url_data(&stream_data);
        assert!(!cands.is_empty());
        assert_eq!(cands[0].quality, "source");
        assert_eq!(cands[0].protocol, "flv");
        assert!(cands
            .iter()
            .any(|c| c.protocol == "hls" && c.quality == "source"));
        assert!(cands
            .iter()
            .any(|c| c.quality == "fhd" && c.protocol == "flv"));
        assert!(cands
            .iter()
            .any(|c| c.quality == "sd" && c.protocol == "flv"));
    }

    #[test]
    fn parse_worker_candidates_supports_v2_and_v1_deduplicated() {
        let payload = json!({
            "is_live": true,
            "room_id": "7412345678901234567",
            "stream_url": "https://pull.example.com/live.flv",
            "stream_urls": [
                { "url": "https://pull.example.com/live.flv", "protocol": "flv", "quality": "source" },
                { "url": "https://pull.example.com/live.m3u8", "protocol": "hls", "quality": "source" }
            ]
        });

        let cands = parse_worker_candidates(&payload);
        assert_eq!(cands.len(), 2);
        assert_eq!(cands[0].protocol, "flv");
        assert_eq!(cands[1].protocol, "hls");
    }

    #[test]
    fn extract_room_id_finds_json_and_universal_data() {
        assert_eq!(
            extract_room_id_from_html(r#"<html>"roomId":"7488889999111222"</html>"#).as_deref(),
            Some("7488889999111222")
        );
        let html = r#"<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{"__DEFAULT_SCOPE__":{"webapp.live-detail":{"liveRoomInfo":{"roomId":"7499990000111222"}}}}</script>"#;
        assert_eq!(
            extract_room_id_from_html(html).as_deref(),
            Some("7499990000111222")
        );
    }
}
