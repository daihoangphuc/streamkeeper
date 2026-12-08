//! Unified recording and probing pipeline for FLV and HLS inputs.

use std::path::PathBuf;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::HeaderMap;
use reqwest::Client;
use tokio::sync::watch;

use crate::error::{Result, TransmuxError};
use crate::flv::{FlvDemuxer, FlvEvent};
use crate::fmp4::ContainerFormat;
use crate::hls_in::{probe_hls_stream, run_hls_input};
use crate::http_client::{build_header_map, validate_http_url, HttpClientPool};
use crate::mpegts::VideoCodec;
use crate::segmenter::{HlsSegmenter, SegmenterConfig};

const MAX_FLV_RECONNECTS: u8 = 2;
const MAX_PROBE_BYTES_FLV: usize = 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputProtocol {
    Auto,
    Flv,
    Hls,
}

impl InputProtocol {
    #[must_use]
    pub fn from_opt_str(s: Option<&str>) -> Self {
        match s.map(|v| v.trim().to_ascii_lowercase()).as_deref() {
            Some("flv") => Self::Flv,
            Some("hls") | Some("m3u8") => Self::Hls,
            _ => Self::Auto,
        }
    }
}

#[derive(Debug, Clone)]
pub struct RecordRequest {
    pub url: String,
    pub out_dir: PathBuf,
    pub start_number: u32,
    pub discontinuity: bool,
    pub segment_seconds: u32,
    pub headers: Vec<(String, String)>,
    pub proxy: Option<String>,
    pub protocol: InputProtocol,
    pub rw_timeout_ms: u64,
    pub container: ContainerFormat,
}

#[derive(Debug, Clone, Default)]
pub struct RecordOutcome {
    pub segments_written: u32,
    pub stopped: bool,
    pub resolution: Option<String>,
    pub video_codec: Option<String>,
    pub audio_codec: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ProbeOutcome {
    pub has_video: bool,
    pub codec: Option<VideoCodec>,
    pub protocol: &'static str,
}

fn detect_protocol_from_url(url: &str, hint: InputProtocol) -> InputProtocol {
    if hint != InputProtocol::Auto {
        return hint;
    }
    let path_part = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if path_part.ends_with(".m3u8") || path_part.contains(".m3u8/") {
        InputProtocol::Hls
    } else if path_part.ends_with(".flv") {
        InputProtocol::Flv
    } else {
        InputProtocol::Auto
    }
}

fn looks_like_hls_response(content_type: &str, peek: &[u8]) -> bool {
    let ct = content_type.to_ascii_lowercase();
    if ct.contains("mpegurl") || ct.contains("x-mpegurl") {
        return true;
    }
    let trimmed = peek
        .iter()
        .copied()
        .skip_while(|b| b.is_ascii_whitespace())
        .take(7)
        .collect::<Vec<_>>();
    trimmed.starts_with(b"#EXTM3U")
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

/// Record a live or VOD FLV/HLS stream to keyframe-aligned MPEG-TS segments + `index.m3u8`.
pub async fn run_record(
    pool: &HttpClientPool,
    req: &RecordRequest,
    mut stop_rx: watch::Receiver<bool>,
) -> Result<RecordOutcome> {
    let parsed_url = validate_http_url(&req.url)?;
    let client = pool.client_for_proxy(req.proxy.as_deref())?;
    let headers = build_header_map(&req.headers);
    let rw_timeout = Duration::from_millis(req.rw_timeout_ms.clamp(2_000, 120_000));

    let seg_cfg = SegmenterConfig::new(
        req.out_dir.clone(),
        req.start_number,
        req.discontinuity,
        req.segment_seconds,
    )
    .with_container(req.container);
    let mut segmenter = HlsSegmenter::new(seg_cfg)?;

    let protocol = detect_protocol_from_url(parsed_url.as_str(), req.protocol);

    let run_res = match protocol {
        InputProtocol::Hls => {
            run_hls_input(
                &client,
                parsed_url.as_str(),
                &headers,
                rw_timeout,
                &mut segmenter,
                &mut stop_rx,
            )
            .await
        }
        InputProtocol::Flv => {
            run_flv_input(
                &client,
                parsed_url.as_str(),
                &headers,
                rw_timeout,
                &mut segmenter,
                &mut stop_rx,
            )
            .await
        }
        InputProtocol::Auto => {
            run_auto_input(
                &client,
                parsed_url.as_str(),
                &headers,
                rw_timeout,
                &mut segmenter,
                &mut stop_rx,
            )
            .await
        }
    };

    // Always flush the in-flight segment so neither graceful Stop nor CDN EOF loses footage.
    let segments_written = segmenter.finish().unwrap_or_else(|_| segmenter.segments_written());
    let stopped = *stop_rx.borrow();
    let meta = segmenter.metadata();

    match run_res {
        Ok(()) => Ok(RecordOutcome {
            segments_written,
            stopped,
            resolution: meta.resolution,
            video_codec: meta.video_codec,
            audio_codec: meta.audio_codec,
        }),
        Err(err) => {
            // If we already captured segments and only hit a normal end/timeout, treat as clean exit
            // when stopped; otherwise propagate error (especially `Unsupported` for FFmpeg fallback!).
            if stopped {
                Ok(RecordOutcome {
                    segments_written,
                    stopped: true,
                    resolution: meta.resolution,
                    video_codec: meta.video_codec,
                    audio_codec: meta.audio_codec,
                })
            } else {
                Err(err)
            }
        }
    }
}

async fn run_auto_input(
    client: &Client,
    url: &str,
    headers: &HeaderMap,
    rw_timeout: Duration,
    segmenter: &mut HlsSegmenter,
    stop_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    let req_fut = client.get(url).headers(headers.clone()).send();
    let resp = tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => return Ok(()),
        res = tokio::time::timeout(rw_timeout, req_fut) => {
            match res {
                Ok(Ok(r)) => r,
                Ok(Err(e)) => return Err(TransmuxError::Http(e.to_string())),
                Err(_) => return Err(TransmuxError::Timeout),
            }
        }
    };
    if !resp.status().is_success() {
        return Err(TransmuxError::Http(format!("stream HTTP {}", resp.status())));
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();

    let mut stream = resp.bytes_stream();
    let first_chunk = tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => return Ok(()),
        next = tokio::time::timeout(rw_timeout, stream.next()) => {
            match next {
                Ok(Some(Ok(b))) => b,
                Ok(Some(Err(e))) => return Err(TransmuxError::Http(e.to_string())),
                Ok(None) => return Ok(()),
                Err(_) => return Err(TransmuxError::Timeout),
            }
        }
    };

    if looks_like_hls_response(&ct, &first_chunk) {
        drop(stream);
        return run_hls_input(client, url, headers, rw_timeout, segmenter, stop_rx).await;
    }

    if first_chunk.len() >= 3 && &first_chunk[..3] == b"FLV" {
        let mut demuxer = FlvDemuxer::new();
        demuxer.push_bytes(&first_chunk, |ev| dispatch_flv_event(ev, segmenter))?;
        return pump_flv_stream(stream, &mut demuxer, segmenter, rw_timeout, stop_rx).await;
    }

    Err(TransmuxError::Unsupported(format!(
        "unrecognized stream container (content-type='{ct}')"
    )))
}

async fn sleep_or_stopped(dur: Duration, stop_rx: &mut watch::Receiver<bool>) -> bool {
    tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => true,
        _ = tokio::time::sleep(dur) => false,
    }
}

async fn run_flv_input(
    client: &Client,
    url: &str,
    headers: &HeaderMap,
    rw_timeout: Duration,
    segmenter: &mut HlsSegmenter,
    stop_rx: &mut watch::Receiver<bool>,
) -> Result<()> {
    let mut attempt: u8 = 0;

    loop {
        if *stop_rx.borrow() {
            return Ok(());
        }

        let req_fut = client.get(url).headers(headers.clone()).send();
        let req_res = tokio::select! {
            biased;
            _ = wait_stopped(stop_rx) => None,
            res = tokio::time::timeout(rw_timeout, req_fut) => Some(res),
        };
        let Some(req_res) = req_res else {
            return Ok(());
        };
        let resp = match req_res {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                if attempt < MAX_FLV_RECONNECTS && segmenter.segments_written() > 0 {
                    attempt += 1;
                    if sleep_or_stopped(Duration::from_secs(u64::from(attempt)), stop_rx).await {
                        return Ok(());
                    }
                    continue;
                }
                return Err(TransmuxError::Http(e.to_string()));
            }
            Err(_) => return Err(TransmuxError::Timeout),
        };

        let status = resp.status();
        if !status.is_success() {
            return Err(TransmuxError::Http(format!("FLV HTTP {status}")));
        }

        let mut demuxer = FlvDemuxer::new();
        let before_segs = segmenter.segments_written();
        let pump_res = pump_flv_stream(
            resp.bytes_stream(),
            &mut demuxer,
            segmenter,
            rw_timeout,
            stop_rx,
        )
        .await;

        match pump_res {
            Ok(()) => {
                // Clean EOF: either the live broadcast ended or the CDN rotated the
                // signed pull URL. Exit immediately so the recorder supervisor checks
                // `adapter.check_live()` and refreshes the signed URL if still live
                // (avoids replaying cached edge buffers or emitting false discontinuities).
                return Ok(());
            }
            Err(err) if err.is_unsupported() => return Err(err),
            Err(err) => {
                // Only retry mid-stream transport errors (e.g. transient TCP reset)
                // when the response had no fixed Content-Length and we already made progress.
                if !*stop_rx.borrow()
                    && segmenter.segments_written() > before_segs
                    && attempt < MAX_FLV_RECONNECTS
                {
                    attempt += 1;
                    segmenter.mark_discontinuity()?;
                    if sleep_or_stopped(Duration::from_secs(u64::from(attempt)), stop_rx).await {
                        return Ok(());
                    }
                    continue;
                }
                return Err(err);
            }
        }
    }
}

async fn pump_flv_stream<S>(
    mut stream: S,
    demuxer: &mut FlvDemuxer,
    segmenter: &mut HlsSegmenter,
    rw_timeout: Duration,
    stop_rx: &mut watch::Receiver<bool>,
) -> Result<()>
where
    S: futures_util::Stream<Item = std::result::Result<bytes::Bytes, reqwest::Error>> + Unpin,
{
    while let Some(item) = tokio::select! {
        biased;
        _ = wait_stopped(stop_rx) => return Ok(()),
        next = tokio::time::timeout(rw_timeout, stream.next()) => {
            match next {
                Ok(v) => v,
                Err(_) => return Err(TransmuxError::Timeout),
            }
        }
    } {
        let chunk = item.map_err(|e| TransmuxError::Http(e.to_string()))?;
        if chunk.is_empty() {
            continue;
        }
        demuxer.push_bytes(&chunk, |ev| dispatch_flv_event(ev, segmenter))?;
    }
    Ok(())
}

fn dispatch_flv_event(ev: FlvEvent<'_>, segmenter: &mut HlsSegmenter) -> Result<()> {
    match ev {
        FlvEvent::VideoConfig {
            codec,
            resolution,
            decoder_config,
        } => {
            if let Some((w, h)) = resolution {
                segmenter.configure_resolution(w, h);
            }
            segmenter.configure_video_decoder_config(codec, decoder_config)
        }
        FlvEvent::AudioConfig { asc } => segmenter.configure_audio_specific_config(asc),
        FlvEvent::VideoFrame {
            codec,
            annex_b,
            pts_90k,
            dts_90k,
            is_keyframe,
        } => segmenter.push_video(codec, annex_b, pts_90k, dts_90k, is_keyframe),
        FlvEvent::AudioFrame { adts, pts_90k } => segmenter.push_audio(adts, pts_90k),
    }
}

/// Lightweight zero-FFmpeg probe: verifies that a video stream (H.264/HEVC) is
/// actually flowing on the given FLV or HLS URL within `timeout_ms`.
pub async fn run_probe(
    pool: &HttpClientPool,
    url: &str,
    protocol_hint: InputProtocol,
    headers_list: &[(String, String)],
    proxy: Option<&str>,
    timeout_ms: u64,
) -> Result<ProbeOutcome> {
    let parsed_url = validate_http_url(url)?;
    let client = pool.client_for_proxy(proxy)?;
    let headers = build_header_map(headers_list);
    let timeout = Duration::from_millis(timeout_ms.clamp(1_000, 30_000));

    let proto = detect_protocol_from_url(parsed_url.as_str(), protocol_hint);
    if proto == InputProtocol::Hls {
        let codec = probe_hls_stream(&client, parsed_url.as_str(), &headers, timeout).await?;
        return Ok(ProbeOutcome {
            has_video: codec.is_some(),
            codec,
            protocol: "hls",
        });
    }

    let resp = tokio::time::timeout(
        timeout,
        client.get(parsed_url.as_str()).headers(headers.clone()).send(),
    )
    .await
    .map_err(|_| TransmuxError::Timeout)?
    .map_err(|e| TransmuxError::Http(e.to_string()))?;

    if !resp.status().is_success() {
        return Ok(ProbeOutcome {
            has_video: false,
            codec: None,
            protocol: "unknown",
        });
    }

    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();

    let mut stream = resp.bytes_stream();
    let Some(first_item) = tokio::time::timeout(timeout, stream.next())
        .await
        .map_err(|_| TransmuxError::Timeout)?
    else {
        return Ok(ProbeOutcome {
            has_video: false,
            codec: None,
            protocol: "unknown",
        });
    };
    let first_chunk = first_item.map_err(|e| TransmuxError::Http(e.to_string()))?;

    if looks_like_hls_response(&ct, &first_chunk) {
        drop(stream);
        let codec = probe_hls_stream(&client, parsed_url.as_str(), &headers, timeout).await?;
        return Ok(ProbeOutcome {
            has_video: codec.is_some(),
            codec,
            protocol: "hls",
        });
    }

    if first_chunk.len() < 3 || &first_chunk[..3] != b"FLV" {
        return Err(TransmuxError::Unsupported(format!(
            "unrecognized stream container during probe (content-type='{ct}')"
        )));
    }

    let mut demux = FlvDemuxer::new();
    let mut found_video: Option<VideoCodec> = None;
    let mut seen_video_frame = false;
    let mut read_bytes = first_chunk.len();

    demux.push_bytes(&first_chunk, |ev| {
        match ev {
            FlvEvent::VideoConfig { codec, .. } => found_video = Some(codec),
            FlvEvent::VideoFrame { codec, .. } => {
                found_video = Some(codec);
                seen_video_frame = true;
            }
            _ => {}
        }
        Ok(())
    })?;

    while !seen_video_frame && read_bytes < MAX_PROBE_BYTES_FLV {
        let Some(item) = tokio::time::timeout(timeout, stream.next())
            .await
            .map_err(|_| TransmuxError::Timeout)?
        else {
            break;
        };
        let chunk = item.map_err(|e| TransmuxError::Http(e.to_string()))?;
        read_bytes += chunk.len();
        demux.push_bytes(&chunk, |ev| {
            match ev {
                FlvEvent::VideoConfig { codec, .. } => found_video = Some(codec),
                FlvEvent::VideoFrame { codec, .. } => {
                    found_video = Some(codec);
                    seen_video_frame = true;
                }
                _ => {}
            }
            Ok(())
        })?;
    }

    Ok(ProbeOutcome {
        has_video: found_video.is_some() && seen_video_frame,
        codec: found_video,
        protocol: "flv",
    })
}
