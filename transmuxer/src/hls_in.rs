//! Streaming HLS (`.m3u8` + `.ts`) input puller and playlist parser.
//!
//! Feeds downloaded `.ts` chunks incrementally into [`TsDemuxer`] (with TikTok
//! missing-PTS repair) and forwards repaired frames into [`HlsSegmenter`].

use std::collections::{HashSet, VecDeque};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use reqwest::header::HeaderMap;
use reqwest::Client;
use tokio::sync::watch;
use url::Url;

use crate::error::{Result, TransmuxError};
use crate::http_client::validate_http_url;
use crate::mpegts::VideoCodec;
use crate::segmenter::HlsSegmenter;
use crate::ts_demux::{TsDemuxer, TsEvent};

const MAX_SEEN_SEGMENTS: usize = 512;
const MAX_PLAYLIST_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug)]
struct MediaSegmentEntry {
    url: String,
    discontinuity: bool,
}

#[derive(Debug)]
enum ParsedPlaylist {
    Master {
        best_variant_url: String,
    },
    Media {
        target_duration: f64,
        endlist: bool,
        segments: Vec<MediaSegmentEntry>,
    },
}

fn parse_playlist(body: &str, base_url: &Url) -> Result<ParsedPlaylist> {
    let mut is_master = false;
    let mut best_bw: u64 = 0;
    let mut pending_bw: Option<u64> = None;
    let mut best_variant_url: Option<String> = None;

    let mut target_duration: f64 = 4.0;
    let mut endlist = false;
    let mut pending_discont = false;
    let mut segments: Vec<MediaSegmentEntry> = Vec::new();

    for raw in body.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('#') {
            if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
                if !rest.to_ascii_uppercase().contains("METHOD=NONE") {
                    return Err(TransmuxError::Unsupported(
                        "encrypted HLS playlist (#EXT-X-KEY)".into(),
                    ));
                }
            } else if line.starts_with("#EXT-X-MAP:") {
                return Err(TransmuxError::Unsupported(
                    "fMP4/CMAF HLS playlist (#EXT-X-MAP)".into(),
                ));
            } else if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
                is_master = true;
                pending_bw = extract_bandwidth(rest).or(Some(1));
            } else if let Some(rest) = line.strip_prefix("#EXT-X-TARGETDURATION:") {
                if let Ok(td) = rest.trim().parse::<f64>() {
                    if td > 0.0 {
                        target_duration = td;
                    }
                }
            } else if line == "#EXT-X-DISCONTINUITY" {
                pending_discont = true;
            } else if line == "#EXT-X-ENDLIST" {
                endlist = true;
            }
            continue;
        }

        let resolved = base_url
            .join(line)
            .map_err(|e| TransmuxError::Parse(format!("invalid HLS entry URI '{line}': {e}")))?;
        let resolved_str = validate_http_url(resolved.as_str())?.to_string();

        if is_master {
            if let Some(bw) = pending_bw.take() {
                if best_variant_url.is_none() || bw >= best_bw {
                    best_bw = bw;
                    best_variant_url = Some(resolved_str);
                }
            }
        } else {
            segments.push(MediaSegmentEntry {
                url: resolved_str,
                discontinuity: pending_discont,
            });
            pending_discont = false;
        }
    }

    if is_master {
        let variant = best_variant_url
            .ok_or_else(|| TransmuxError::Parse("master playlist has no variants".into()))?;
        return Ok(ParsedPlaylist::Master {
            best_variant_url: variant,
        });
    }

    Ok(ParsedPlaylist::Media {
        target_duration,
        endlist,
        segments,
    })
}

fn extract_bandwidth(attrs: &str) -> Option<u64> {
    for part in attrs.split(',') {
        let trimmed = part.trim();
        if let Some(val) = trimmed
            .strip_prefix("BANDWIDTH=")
            .or_else(|| trimmed.strip_prefix("bandwidth="))
        {
            if let Ok(bw) = val.trim().parse::<u64>() {
                return Some(bw);
            }
        }
    }
    None
}

async fn fetch_text_with_cancel(
    client: &Client,
    url: &str,
    headers: &HeaderMap,
    timeout: Duration,
    stop_rx: &mut watch::Receiver<bool>,
) -> Result<Option<(Url, String)>> {
    if *stop_rx.borrow() {
        return Ok(None);
    }
    let req_fut = client.get(url).headers(headers.clone()).send();
    let resp = tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => return Ok(None),
        res = tokio::time::timeout(timeout, req_fut) => {
            match res {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => return Err(TransmuxError::Http(e.to_string())),
                Err(_) => return Err(TransmuxError::Timeout),
            }
        }
    };
    let status = resp.status();
    if !status.is_success() {
        return Err(TransmuxError::Http(format!("HLS manifest HTTP {status}")));
    }
    let final_url = resp.url().clone();
    let mut bytes = Vec::with_capacity(4096);
    let mut stream = resp.bytes_stream();
    while let Some(item) = tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => return Ok(None),
        next = tokio::time::timeout(timeout, stream.next()) => {
            match next {
                Ok(v) => v,
                Err(_) => return Err(TransmuxError::Timeout),
            }
        }
    } {
        let chunk = item.map_err(|e| TransmuxError::Http(e.to_string()))?;
        if bytes.len() + chunk.len() > MAX_PLAYLIST_BYTES {
            return Err(TransmuxError::Parse("HLS manifest exceeds 2 MiB limit".into()));
        }
        bytes.extend_from_slice(&chunk);
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    Ok(Some((final_url, text)))
}

async fn wait_stopped(stop_rx: &mut watch::Receiver<bool>) {
    if *stop_rx.borrow() {
        return;
    }
    while stop_rx.changed().await.is_ok() {
        if *stop_rx.borrow() {
            return;
        }
    }
}

/// Pull an HLS source playlist + `.ts` segments into `segmenter` until EOF,
/// cancellation, or `rw_timeout` stall.
pub async fn run_hls_input(
    client: &Client,
    initial_url: &str,
    headers: &HeaderMap,
    rw_timeout: Duration,
    segmenter: &mut HlsSegmenter,
    stop_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    let mut media_url = initial_url.to_owned();
    let mut demuxer = TsDemuxer::new();
    let mut seen_order: VecDeque<String> = VecDeque::with_capacity(MAX_SEEN_SEGMENTS);
    let mut seen_set: HashSet<String> = HashSet::with_capacity(MAX_SEEN_SEGMENTS);
    let mut last_progress = Instant::now();
    let mut master_hops = 0u8;

    loop {
        if *stop_rx.borrow() {
            break;
        }

        let Some((final_url, body)) =
            fetch_text_with_cancel(client, &media_url, headers, rw_timeout, stop_rx).await?
        else {
            break;
        };

        let parsed = parse_playlist(&body, &final_url)?;
        match parsed {
            ParsedPlaylist::Master { best_variant_url } => {
                master_hops += 1;
                if master_hops > 3 {
                    return Err(TransmuxError::Parse("too many nested master playlists".into()));
                }
                media_url = best_variant_url;
                continue;
            }
            ParsedPlaylist::Media {
                target_duration,
                endlist,
                segments,
            } => {
                let mut fetched_any = false;
                for seg in segments {
                    if *stop_rx.borrow() {
                        break;
                    }
                    if seen_set.contains(&seg.url) {
                        continue;
                    }
                    if seen_order.len() >= MAX_SEEN_SEGMENTS {
                        if let Some(old) = seen_order.pop_front() {
                            seen_set.remove(&old);
                        }
                    }
                    seen_set.insert(seg.url.clone());
                    seen_order.push_back(seg.url.clone());

                    if seg.discontinuity && fetched_any {
                        demuxer.reset_timeline();
                        segmenter.mark_discontinuity()?;
                    }

                    let got_bytes = pull_ts_segment_with_retry(
                        client,
                        &seg.url,
                        headers,
                        rw_timeout,
                        &mut demuxer,
                        segmenter,
                        stop_rx,
                    )
                    .await?;
                    if got_bytes {
                        fetched_any = true;
                        last_progress = Instant::now();
                    }
                }

                if endlist || *stop_rx.borrow() {
                    break;
                }

                if !fetched_any && last_progress.elapsed() >= rw_timeout {
                    return Err(TransmuxError::Timeout);
                }

                let poll_delay = Duration::from_secs_f64((target_duration / 2.0).clamp(1.0, 5.0));
                tokio::select! {
                    biased;
                    _ = wait_stopped(stop_rx) => break,
                    _ = tokio::time::sleep(poll_delay) => {}
                }
            }
        }
    }

    Ok(())
}

const MAX_SEG_TRANSIENT_RETRIES: u8 = 2;

fn is_retryable_segment_status(status: reqwest::StatusCode) -> bool {
    status.is_server_error() || status.as_u16() == 429 || status.as_u16() == 408
}

/// Retry transient single-segment HTTP 5xx/429/timeout failures before any bytes
/// have been emitted so brief CDN hiccups do not abort the live pull and inject
/// an unnecessary `#EXT-X-DISCONTINUITY`.
async fn pull_ts_segment_with_retry(
    client: &Client,
    seg_url: &str,
    headers: &HeaderMap,
    rw_timeout: Duration,
    demuxer: &mut TsDemuxer,
    segmenter: &mut HlsSegmenter,
    stop_rx: &mut watch::Receiver<bool>,
) -> Result<bool> {
    for attempt in 0..=MAX_SEG_TRANSIENT_RETRIES {
        match pull_ts_segment(
            client, seg_url, headers, rw_timeout, demuxer, segmenter, stop_rx,
        )
        .await
        {
            Ok(got_bytes) => return Ok(got_bytes),
            Err((_err, got_bytes, retryable))
                if !got_bytes && retryable && attempt < MAX_SEG_TRANSIENT_RETRIES && !*stop_rx.borrow() =>
            {
                let delay = Duration::from_millis(300 * u64::from(attempt + 1));
                tokio::select! {
                    biased;
                    _ = wait_stopped(stop_rx) => return Ok(false),
                    _ = tokio::time::sleep(delay) => {}
                }
            }
            Err((err, _, _)) => return Err(err),
        }
    }
    Ok(false)
}

async fn pull_ts_segment(
    client: &Client,
    seg_url: &str,
    headers: &HeaderMap,
    rw_timeout: Duration,
    demuxer: &mut TsDemuxer,
    segmenter: &mut HlsSegmenter,
    stop_rx: &mut watch::Receiver<bool>,
) -> std::result::Result<bool, (TransmuxError, bool, bool)> {
    let req_fut = client.get(seg_url).headers(headers.clone()).send();
    let resp = tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => return Ok(false),
        res = tokio::time::timeout(rw_timeout, req_fut) => {
            match res {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => return Err((TransmuxError::Http(e.to_string()), false, true)),
                Err(_) => return Err((TransmuxError::Timeout, false, true)),
            }
        }
    };
    if !resp.status().is_success() {
        let status = resp.status();
        return Err((
            TransmuxError::Http(format!("HLS segment HTTP {status}")),
            false,
            is_retryable_segment_status(status),
        ));
    }

    let mut got_bytes = false;
    let mut stream = resp.bytes_stream();
    while let Some(item) = tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => return Ok(got_bytes),
        next = tokio::time::timeout(rw_timeout, stream.next()) => {
            match next {
                Ok(v) => v,
                Err(_) => return Err((TransmuxError::Timeout, got_bytes, !got_bytes)),
            }
        }
    } {
        let chunk = item.map_err(|e| (TransmuxError::Http(e.to_string()), got_bytes, !got_bytes))?;
        if chunk.is_empty() {
            continue;
        }
        got_bytes = true;
        demuxer
            .push_bytes(&chunk, |ev| dispatch_ts_event(ev, segmenter))
            .map_err(|e| (e, got_bytes, false))?;
    }

    demuxer
        .flush_segment(|ev| dispatch_ts_event(ev, segmenter))
        .map_err(|e| (e, got_bytes, false))?;
    Ok(got_bytes)
}

fn dispatch_ts_event(ev: TsEvent<'_>, segmenter: &mut HlsSegmenter) -> Result<()> {
    match ev {
        TsEvent::VideoFrame {
            codec,
            annex_b,
            pts_90k,
            dts_90k,
            is_keyframe,
        } => segmenter.push_video(codec, annex_b, pts_90k, dts_90k, is_keyframe),
        TsEvent::AudioFrame { adts, pts_90k } => segmenter.push_audio(adts, pts_90k),
    }
}

/// Fast, zero-FFmpeg probe for an HLS playlist: fetches the playlist and peeks
/// the first `.ts` segment's PAT/PMT to confirm a supported video stream flows.
pub async fn probe_hls_stream(
    client: &Client,
    initial_url: &str,
    headers: &HeaderMap,
    timeout: Duration,
) -> Result<Option<VideoCodec>> {
    let (_tx, mut rx) = watch::channel(false);
    let mut url = initial_url.to_owned();
    for _ in 0..3 {
        let Some((final_url, body)) =
            fetch_text_with_cancel(client, &url, headers, timeout, &mut rx).await?
        else {
            return Ok(None);
        };
        match parse_playlist(&body, &final_url)? {
            ParsedPlaylist::Master { best_variant_url } => {
                url = best_variant_url;
            }
            ParsedPlaylist::Media { segments, .. } => {
                let Some(first) = segments.first() else {
                    return Ok(None);
                };
                let resp = tokio::time::timeout(
                    timeout,
                    client.get(&first.url).headers(headers.clone()).send(),
                )
                .await
                .map_err(|_| TransmuxError::Timeout)?
                .map_err(|e| TransmuxError::Http(e.to_string()))?;
                if !resp.status().is_success() {
                    return Ok(None);
                }
                let mut demux = TsDemuxer::new();
                let mut stream = resp.bytes_stream();
                let mut read_bytes = 0usize;
                let max_probe_bytes = 512 * 1024;
                while let Some(item) = tokio::time::timeout(timeout, stream.next())
                    .await
                    .map_err(|_| TransmuxError::Timeout)?
                {
                    let chunk = item.map_err(|e| TransmuxError::Http(e.to_string()))?;
                    read_bytes += chunk.len();
                    demux.push_bytes(&chunk, |_| Ok(()))?;
                    if let Some(codec) = demux.video_codec() {
                        return Ok(Some(codec));
                    }
                    if read_bytes >= max_probe_bytes {
                        break;
                    }
                }
                return Ok(demux.video_codec());
            }
        }
    }
    Ok(None)
}
