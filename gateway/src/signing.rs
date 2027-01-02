use hmac::{Hmac, Mac};
use percent_encoding::percent_decode_str;
use sha2::Sha256;
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Component, Path};
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

/// Validate a storage key before it touches the filesystem.
/// Mirrors `TelegramStorage._safe_key_parts` in `backend/packages/storage/telegram.py`.
/// Also rejects `:` to block Windows drive prefixes (`C:`) and NTFS ADS (`::$DATA`).
pub fn safe_key_parts(key: &str) -> Option<Vec<&str>> {
    let clean = key.trim_matches('/');
    if clean.is_empty() || clean.contains('\\') || clean.contains('\0') || clean.contains(':') {
        return None;
    }
    let parts: Vec<&str> = clean.split('/').collect();
    if parts.iter().any(|p| {
        if p.is_empty() || *p == "." || *p == ".." {
            return true;
        }
        let mut comps = Path::new(p).components();
        !matches!(
            (comps.next(), comps.next()),
            (Some(Component::Normal(_)), None)
        )
    }) {
        return None;
    }
    Some(parts)
}

/// Directory part of a storage key with no leading/trailing slash.
/// Mirrors `SignedUrlMixin.prefix_of` in `backend/packages/storage/signing.py`.
pub fn prefix_of(key: &str) -> &str {
    let clean = key.trim_matches('/');
    match clean.rsplit_once('/') {
        Some((dir, _)) => dir,
        None => "",
    }
}

pub fn decode_path_key(raw_path: &str) -> Option<String> {
    let rest = raw_path.strip_prefix("/media/")?;
    let decoded = percent_decode_str(rest).decode_utf8().ok()?;
    let clean = decoded.trim_start_matches('/').to_string();
    if clean.is_empty()
        || clean.ends_with('/')
        || clean.contains("//")
        || clean.contains('\\')
        || clean.contains('\0')
        || clean.contains(':')
        || clean
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return None;
    }
    Some(clean)
}

/// Parse URL query string matching Python `urllib.parse.parse_qs` last-value semantics.
pub fn parse_query_last(raw_query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if raw_query.is_empty() {
        return map;
    }
    for pair in raw_query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = match pair.split_once('=') {
            Some((k, v)) => (k, v),
            None => (pair, ""),
        };
        let k = decode_query_component(raw_k);
        let v = decode_query_component(raw_v);
        if !k.is_empty() {
            map.insert(k, v);
        }
    }
    map
}

fn decode_query_component(raw: &str) -> String {
    if !raw.contains('%') && !raw.contains('+') {
        return raw.to_string();
    }
    let plus_space = raw.replace('+', " ");
    percent_decode_str(&plus_space)
        .decode_utf8_lossy()
        .into_owned()
}

fn decode_query_cow(raw: &str) -> Cow<'_, str> {
    if !raw.contains('%') && !raw.contains('+') {
        return Cow::Borrowed(raw);
    }
    Cow::Owned(decode_query_component(raw))
}

#[derive(Default)]
pub struct MediaQueryParams<'a> {
    pub exp: Option<Cow<'a, str>>,
    pub sig: Option<Cow<'a, str>>,
    pub p: Option<Cow<'a, str>>,
    pub dl: Option<Cow<'a, str>>,
    pub r: Option<Cow<'a, str>>,
    pub m: Option<Cow<'a, str>>,
    pub v: Option<Cow<'a, str>>,
}

/// Zero-allocation (when unescaped) query extractor for `/media/*` signed params.
pub fn parse_media_query(raw_query: &str) -> MediaQueryParams<'_> {
    let mut params = MediaQueryParams::default();
    if raw_query.is_empty() {
        return params;
    }
    for pair in raw_query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
        match raw_k {
            "exp" => params.exp = Some(decode_query_cow(raw_v)),
            "sig" => params.sig = Some(decode_query_cow(raw_v)),
            "p" => params.p = Some(decode_query_cow(raw_v)),
            "dl" => params.dl = Some(decode_query_cow(raw_v)),
            "r" => params.r = Some(decode_query_cow(raw_v)),
            "m" => params.m = Some(decode_query_cow(raw_v)),
            "v" => params.v = Some(decode_query_cow(raw_v)),
            _ if raw_k.contains('%') || raw_k.contains('+') => {
                match decode_query_component(raw_k).as_str() {
                    "exp" => params.exp = Some(decode_query_cow(raw_v)),
                    "sig" => params.sig = Some(decode_query_cow(raw_v)),
                    "p" => params.p = Some(decode_query_cow(raw_v)),
                    "dl" => params.dl = Some(decode_query_cow(raw_v)),
                    "r" => params.r = Some(decode_query_cow(raw_v)),
                    "m" => params.m = Some(decode_query_cow(raw_v)),
                    "v" => params.v = Some(decode_query_cow(raw_v)),
                    _ => {}
                }
            }
            _ => {}
        }
    }
    params
}

fn is_safe_manifest_name(name: &str) -> bool {
    let trimmed = name.trim();
    let bytes = trimmed.as_bytes();
    !trimmed.is_empty()
        && !trimmed.contains("..")
        && !trimmed.contains('/')
        && !trimmed.contains('\\')
        && !trimmed.contains('\0')
        && !trimmed.contains(':')
        && bytes.len() > 5
        && bytes[bytes.len() - 5..].eq_ignore_ascii_case(b".m3u8")
}

fn is_clip_manifest_name(name: &str) -> bool {
    let trimmed = name.trim();
    let bytes = trimmed.as_bytes();
    is_safe_manifest_name(trimmed) && bytes.len() > 10 && bytes[..5].eq_ignore_ascii_case(b"clip_")
}

fn parse_seg_range(raw: &str) -> Option<(u64, u64)> {
    let trimmed = raw.trim();
    let (s_str, e_str) = trimmed.split_once('-')?;
    if s_str.is_empty()
        || e_str.is_empty()
        || !s_str.bytes().all(|b| b.is_ascii_digit())
        || !e_str.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let start = s_str.parse::<u64>().ok()?;
    let end = e_str.parse::<u64>().ok()?;
    if end < start {
        return None;
    }
    Some((start, end))
}

fn is_hls_init_name(filename: &str) -> bool {
    let lower = filename.trim().to_ascii_lowercase();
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

fn parse_ts_segment_index(clean_key: &str) -> Option<u64> {
    let trimmed = clean_key.trim_matches('/');
    let filename = trimmed.rsplit('/').next()?;
    let lower = filename.to_ascii_lowercase();
    let rest = lower.strip_prefix("seg_")?;
    let stem = rest
        .strip_suffix(".ts")
        .or_else(|| rest.strip_suffix(".m4s"))?;
    let digits = if let Some((seg_part, part_part)) = stem.split_once("_part") {
        if part_part.is_empty() || !part_part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        seg_part
    } else if let Some((seg_part, part_part)) = stem.split_once("_p") {
        if part_part.is_empty() || !part_part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        seg_part
    } else {
        stem
    };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse::<u64>().ok()
}

pub fn current_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(i64::MAX)
}

pub fn verify_media_access(
    clean_key: &str,
    query: &HashMap<String, String>,
    header_node_auth: Option<&str>,
    secret_key: &str,
    edge_node_auth_secret: &str,
    now_unix: i64,
) -> bool {
    verify_media_access_parts(
        clean_key,
        query.get("exp").map(String::as_str),
        query.get("sig").map(String::as_str),
        query.get("p").map(String::as_str),
        query.get("dl").map(String::as_str),
        query.get("r").map(String::as_str),
        query.get("m").map(String::as_str),
        query.get("v").map(String::as_str),
        header_node_auth,
        secret_key,
        edge_node_auth_secret,
        now_unix,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn verify_media_access_parts(
    clean_key: &str,
    exp_param: Option<&str>,
    sig_param: Option<&str>,
    p_param: Option<&str>,
    dl_param: Option<&str>,
    r_param: Option<&str>,
    m_param: Option<&str>,
    v_param: Option<&str>,
    header_node_auth: Option<&str>,
    secret_key: &str,
    edge_node_auth_secret: &str,
    now_unix: i64,
) -> bool {
    if clean_key.is_empty()
        || clean_key.ends_with('/')
        || clean_key.contains("//")
        || clean_key.contains('\\')
        || clean_key.contains('\0')
        || clean_key
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return false;
    }

    let expected_token = edge_node_auth_secret.trim();
    let supplied_token = header_node_auth.map(str::trim).unwrap_or("");
    if !expected_token.is_empty()
        && !supplied_token.is_empty()
        && ct_equal(supplied_token.as_bytes(), expected_token.as_bytes())
    {
        return true;
    }

    let Some(exp_raw) = exp_param else {
        return false;
    };
    let Some(sig) = sig_param else {
        return false;
    };
    let Ok(exp_i) = exp_raw.trim().parse::<i64>() else {
        return false;
    };
    if exp_i < now_unix {
        return false;
    }

    if secret_key.is_empty() {
        return false;
    }

    let is_prefix = matches!(p_param, Some("1" | "true"));
    let is_dl = matches!(dl_param, Some("1" | "true"));

    let msg = if is_prefix {
        // Prefix grants are strictly for HLS streaming; reject dl=1 so clients cannot
        // bypass Pingora's zero-hop disk cache or turn prefix grants into attachments.
        if is_dl {
            return false;
        }
        let prefix = prefix_of(clean_key);
        if prefix.is_empty() {
            return false;
        }
        if matches!(v_param.map(str::trim), Some("1")) {
            // ABR master grant parity with signing.py verify_prefix(master=True):
            // allowlist master/index/segments + low/ subtree under the base.
            if r_param.map(str::trim).is_some_and(|r| !r.is_empty()) {
                return false;
            }
            let (base, rel): (&str, String) = match clean_key.rfind("/low/") {
                Some(idx) => (&clean_key[..idx], format!("low/{}", &clean_key[idx + 5..])),
                None => (
                    prefix,
                    clean_key.rsplit('/').next().unwrap_or("").to_string(),
                ),
            };
            if base.is_empty() {
                return false;
            }
            let filename = rel.rsplit('/').next().unwrap_or("");
            let allowed = matches!(
                rel.as_str(),
                "master.m3u8" | "index.m3u8" | "low/index.m3u8"
            ) || (rel.matches('/').count() <= 1
                && (parse_ts_segment_index(&rel).is_some() || is_hls_init_name(filename))
                && (!rel.contains('/') || rel.starts_with("low/")));
            if !allowed {
                return false;
            }
            format!("prefix:{base}:{exp_i}:master:master.m3u8")
        } else if let Some(raw_r) = r_param.map(str::trim).filter(|s| !s.is_empty()) {
            let Some((start_i, end_i)) = parse_seg_range(raw_r) else {
                return false;
            };
            let filename = clean_key.rsplit('/').next().unwrap_or("");
            let in_range_ts = parse_ts_segment_index(clean_key)
                .is_some_and(|seg_idx| seg_idx >= start_i && seg_idx <= end_i);
            let is_init_mp4 = is_hls_init_name(filename);

            if let Some(raw_m) = m_param.map(str::trim).filter(|s| !s.is_empty()) {
                if !is_safe_manifest_name(raw_m) {
                    return false;
                }
                if filename != raw_m && !in_range_ts && !is_init_mp4 {
                    return false;
                }
                format!("prefix:{prefix}:{exp_i}:{start_i}-{end_i}:{raw_m}")
            } else {
                if !is_clip_manifest_name(filename) && !in_range_ts && !is_init_mp4 {
                    return false;
                }
                format!("prefix:{prefix}:{exp_i}:{start_i}-{end_i}")
            }
        } else if let Some(raw_m) = m_param.map(str::trim).filter(|s| !s.is_empty()) {
            // Manifest-bound grant (no range): only this manifest plus
            // segment/init siblings, never storyboard/thumbnail/other
            // manifests in the same directory.
            if !is_safe_manifest_name(raw_m) {
                return false;
            }
            let filename = clean_key.rsplit('/').next().unwrap_or("");
            let is_segment = parse_ts_segment_index(clean_key).is_some();
            let is_init_mp4 = is_hls_init_name(filename);
            if filename != raw_m && !is_segment && !is_init_mp4 {
                return false;
            }
            format!("prefix:{prefix}:{exp_i}:manifest:{raw_m}")
        } else {
            // Bare prefix grants are no longer accepted.
            return false;
        }
    } else {
        format!("{clean_key}:{exp_i}:{}", if is_dl { 1 } else { 0 })
    };

    let Ok(mut mac) = HmacSha256::new_from_slice(secret_key.as_bytes()) else {
        return false;
    };
    mac.update(msg.as_bytes());

    let sig_trimmed = sig.trim();
    let mut sig_bytes = [0u8; 32];
    if hex::decode_to_slice(sig_trimmed, &mut sig_bytes).is_err() {
        return false;
    }
    let expected_bytes = mac.finalize().into_bytes();
    ct_equal(&expected_bytes, &sig_bytes)
}

fn ct_equal(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && bool::from(a.ct_eq(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign_for_test(msg: &str, secret: &str) -> String {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(msg.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }

    #[test]
    fn test_safe_key_parts_rejects_traversal() {
        assert!(safe_key_parts("").is_none());
        assert!(safe_key_parts("../secret").is_none());
        assert!(safe_key_parts("a/../../b").is_none());
        assert!(safe_key_parts("a\\b.ts").is_none());
        assert!(safe_key_parts("C:/Windows/win.ini").is_none());
        assert!(safe_key_parts("index.html::$DATA").is_none());
        assert_eq!(
            safe_key_parts("/tiktok/user/sid/seg_00000.ts"),
            Some(vec!["tiktok", "user", "sid", "seg_00000.ts"])
        );
    }

    #[test]
    fn test_master_grant_scope() {
        let secret = "super-secret-key";
        let now = 1_700_000_000;
        let exp = now + 3600;
        // Parity vector: Python _sign_prefix(base, exp, master=True)
        let sig = sign_for_test(
            &format!("prefix:tiktok/u/s:{exp}:master:master.m3u8"),
            secret,
        );
        let q = parse_query_last(&format!("exp={exp}&sig={sig}&p=1&v=1&m=master.m3u8"));
        for key in [
            "tiktok/u/s/master.m3u8",
            "tiktok/u/s/index.m3u8",
            "tiktok/u/s/seg_00001.ts",
            "tiktok/u/s/low/index.m3u8",
            "tiktok/u/s/low/seg_00001.ts",
        ] {
            assert!(verify_media_access(key, &q, None, secret, "", now), "{key}");
        }
        for key in [
            "tiktok/u/s/storyboard.jpg",
            "tiktok/u/s/clip_abc.m3u8",
            "tiktok/u/other/seg_00001.ts",
            "tiktok/u/s/low/evil/seg_00001.ts",
        ] {
            assert!(
                !verify_media_access(key, &q, None, secret, "", now),
                "{key}"
            );
        }
    }

    #[test]
    fn test_verify_single_and_prefix_signatures() {
        let secret = "super-secret-key";
        let now = 1_700_000_000;
        let exp = now + 3600;

        // Matches Python SignedUrlMixin._sign("tiktok/u/s/thumb.webp", exp, False)
        let sig = sign_for_test(&format!("tiktok/u/s/thumb.webp:{exp}:0"), secret);
        let q = parse_query_last(&format!("exp={exp}&sig={sig}"));
        assert!(verify_media_access(
            "tiktok/u/s/thumb.webp",
            &q,
            None,
            secret,
            "",
            now
        ));

        // Wrong dl flag fails
        let q_dl = parse_query_last(&format!("exp={exp}&sig={sig}&dl=1"));
        assert!(!verify_media_access(
            "tiktok/u/s/thumb.webp",
            &q_dl,
            None,
            secret,
            "",
            now
        ));

        // Expired fails
        assert!(!verify_media_access(
            "tiktok/u/s/thumb.webp",
            &q,
            None,
            secret,
            "",
            exp + 1
        ));

        // Manifest-bound prefix signature matches segment siblings only
        let psig = sign_for_test(
            &format!("prefix:tiktok/u/s:{exp}:manifest:index.m3u8"),
            secret,
        );
        let pq = parse_query_last(&format!("exp={exp}&sig={psig}&p=1&m=index.m3u8"));
        assert!(verify_media_access(
            "tiktok/u/s/seg_00005.ts",
            &pq,
            None,
            secret,
            "",
            now
        ));
        assert!(verify_media_access(
            "tiktok/u/s/index.m3u8",
            &pq,
            None,
            secret,
            "",
            now
        ));
        // Storyboard/other manifests are outside the grant
        assert!(!verify_media_access(
            "tiktok/u/s/storyboard.jpg",
            &pq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/other/seg_00005.ts",
            &pq,
            None,
            secret,
            "",
            now
        ));
        // Bare prefix grants are rejected
        let bsig = sign_for_test(&format!("prefix:tiktok/u/s:{exp}"), secret);
        let bq = parse_query_last(&format!("exp={exp}&sig={bsig}&p=1"));
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00005.ts",
            &bq,
            None,
            secret,
            "",
            now
        ));

        // Node auth bypasses exp/sig ONLY via x-node-auth header (never query param)
        let empty = HashMap::new();
        assert!(verify_media_access(
            "tiktok/u/s/seg_00005.ts",
            &empty,
            Some("node-secret-token"),
            secret,
            "node-secret-token",
            now
        ));
        let query_token = parse_query_last("node_token=node-secret-token");
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00005.ts",
            &query_token,
            None,
            secret,
            "node-secret-token",
            now
        ));

        // Range-bounded prefix signature (per-user clip isolation)
        let rsig = sign_for_test(&format!("prefix:tiktok/u/s:{exp}:120-180"), secret);
        let rq = parse_query_last(&format!("exp={exp}&sig={rsig}&p=1&r=120-180"));
        assert!(verify_media_access(
            "tiktok/u/s/clip_abc.m3u8",
            &rq,
            None,
            secret,
            "",
            now
        ));
        assert!(verify_media_access(
            "tiktok/u/s/seg_00120.ts",
            &rq,
            None,
            secret,
            "",
            now
        ));
        assert!(verify_media_access(
            "tiktok/u/s/seg_00150_p01.ts",
            &rq,
            None,
            secret,
            "",
            now
        ));
        // Out-of-range sibling segment belonging to Admin MUST be denied
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00119.ts",
            &rq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00181.ts",
            &rq,
            None,
            secret,
            "",
            now
        ));
        // Tampering with r= query param fails HMAC
        let tampered = parse_query_last(&format!("exp={exp}&sig={rsig}&p=1&r=0-999"));
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00010.ts",
            &tampered,
            None,
            secret,
            "",
            now
        ));

        // Trailing slash, double slash, and dl=1 prefix bypasses MUST fail
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00120.ts/",
            &rq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s//seg_00120.ts",
            &rq,
            None,
            secret,
            "",
            now
        ));
        let pq_dl = parse_query_last(&format!("exp={exp}&sig={psig}&p=1&dl=1"));
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00005.ts",
            &pq_dl,
            None,
            secret,
            "",
            now
        ));

        // Manifest-bound prefix signature blocks sibling manifests (index.m3u8, clip_other.m3u8)
        let msig = sign_for_test(
            &format!("prefix:tiktok/u/s:{exp}:10-20:clip_abc.m3u8"),
            secret,
        );
        let mq = parse_query_last(&format!("exp={exp}&sig={msig}&p=1&r=10-20&m=clip_abc.m3u8"));
        assert!(verify_media_access(
            "tiktok/u/s/clip_abc.m3u8",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(verify_media_access(
            "tiktok/u/s/Seg_00015_PART2.TS",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s/index.m3u8",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s/clip_other.m3u8",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s/thumb.webp",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00021.ts",
            &mq,
            None,
            secret,
            "",
            now
        ));

        // CMAF / fMP4 (.m4s + init.mp4 / init_NNNNN.mp4) range-bounded clip parity
        assert!(verify_media_access(
            "tiktok/u/s/seg_00015.m4s",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(verify_media_access(
            "tiktok/u/s/init.mp4",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(verify_media_access(
            "tiktok/u/s/init_00010.mp4",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s/seg_00021.m4s",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s/final.mp4",
            &mq,
            None,
            secret,
            "",
            now
        ));
        assert!(!verify_media_access(
            "tiktok/u/s/init_12.mp4",
            &mq,
            None,
            secret,
            "",
            now
        ));
    }

    #[test]
    fn test_multibyte_utf8_manifest_and_path_never_panic() {
        let secret = "super-secret-key";
        let now = 1_700_000_000;
        let exp = now + 3600;

        // Multibyte UTF-8 strings where `len() - 5` or `..5` fall mid-codepoint.
        assert!(!is_safe_manifest_name("ééé"));
        assert!(!is_safe_manifest_name("🚀é"));
        assert!(!is_clip_manifest_name("ééé.m3u8"));
        assert!(!is_clip_manifest_name("🚀a.m3u8"));
        assert!(is_safe_manifest_name("ééé.m3u8"));
        assert!(is_clip_manifest_name("clip_é.m3u8"));

        let q_m = parse_query_last(&format!("exp={exp}&sig=00&p=1&r=0-1&m=%C3%A9%C3%A9%C3%A9"));
        assert!(!verify_media_access("a/b", &q_m, None, secret, "", now));

        let q_r = parse_query_last(&format!("exp={exp}&sig=00&p=1&r=0-1"));
        assert!(!verify_media_access(
            "a/ééé.m3u8",
            &q_r,
            None,
            secret,
            "",
            now
        ));
    }
}
