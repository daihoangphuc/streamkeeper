use hmac::{Hmac, Mac};
use percent_encoding::percent_decode_str;
use sha2::Sha256;
use std::collections::HashMap;
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

type HmacSha256 = Hmac<Sha256>;

/// Validate a storage key before it touches the filesystem.
/// Mirrors `TelegramStorage._safe_key_parts` in `backend/packages/storage/telegram.py`.
pub fn safe_key_parts(key: &str) -> Option<Vec<&str>> {
    let clean = key.trim_matches('/');
    if clean.is_empty() || clean.contains('\\') || clean.contains('\0') {
        return None;
    }
    let parts: Vec<&str> = clean.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == "..")
    {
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
    if clean.is_empty() {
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
    let plus_space = raw.replace('+', " ");
    percent_decode_str(&plus_space)
        .decode_utf8_lossy()
        .into_owned()
}

pub fn current_unix_seconds() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn verify_media_access(
    clean_key: &str,
    query: &HashMap<String, String>,
    header_node_auth: Option<&str>,
    secret_key: &str,
    edge_node_auth_secret: &str,
    now_unix: i64,
) -> bool {
    let expected_token = edge_node_auth_secret.trim();
    let supplied_token = header_node_auth.map(str::trim).unwrap_or("");
    if !expected_token.is_empty()
        && !supplied_token.is_empty()
        && ct_equal(supplied_token.as_bytes(), expected_token.as_bytes())
    {
        return true;
    }

    let Some(exp_raw) = query.get("exp") else {
        return false;
    };
    let Some(sig) = query.get("sig") else {
        return false;
    };
    let Ok(exp_i) = exp_raw.trim().parse::<i64>() else {
        return false;
    };
    if exp_i < now_unix {
        return false;
    }

    let is_prefix = matches!(query.get("p").map(String::as_str), Some("1" | "true"));
    let is_dl = matches!(query.get("dl").map(String::as_str), Some("1" | "true"));

    let msg = if is_prefix {
        format!("prefix:{}:{exp_i}", prefix_of(clean_key))
    } else {
        format!("{clean_key}:{exp_i}:{}", if is_dl { 1 } else { 0 })
    };

    let Ok(mut mac) = HmacSha256::new_from_slice(secret_key.as_bytes()) else {
        return false;
    };
    mac.update(msg.as_bytes());
    let expected_hex = hex::encode(mac.finalize().into_bytes());
    ct_equal(expected_hex.as_bytes(), sig.trim().as_bytes())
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
        assert_eq!(
            safe_key_parts("/tiktok/user/sid/seg_00000.ts"),
            Some(vec!["tiktok", "user", "sid", "seg_00000.ts"])
        );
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

        // Prefix signature matches any sibling segment under same directory
        let psig = sign_for_test(&format!("prefix:tiktok/u/s:{exp}"), secret);
        let pq = parse_query_last(&format!("exp={exp}&sig={psig}&p=1"));
        assert!(verify_media_access(
            "tiktok/u/s/seg_00005.ts",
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
    }
}
